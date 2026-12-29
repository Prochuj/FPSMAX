//! Priorities and cores the user wants a program to always have.
use crate::process::{Proc, Rule as Change};
use crate::util::{Action, Lock, data_dir, now_ms, read_json, write_json};
use crate::{backup, counters, cpu, os, procs};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Duration;

const POLL: Duration = Duration::from_secs(2);
/// GPU priority is refused until the program has loaded graphics, which a game does a moment after it starts.
const GPU_ATTEMPTS: u32 = 15;

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Rule {
    exe: String,
    enabled: bool,
    priority: Option<String>,
    io: Option<String>,
    gpu: Option<String>,
    cpus: Option<Vec<u32>>,
}

type Failures = BTreeMap<&'static str, String>;

struct Applied {
    exe: String,
    failures: Failures,
    gpu_attempts: u32,
}

struct State {
    rules: Vec<Rule>,
    applied: BTreeMap<u32, Applied>,
    watching: bool,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

/// Input comes from the window or an editable file, so nothing in it is trusted.
fn parse(raw: &Value) -> Option<Rule> {
    let mut exe = raw["exe"].as_str()?.trim().to_lowercase();
    if !exe.is_empty() && !exe.ends_with(".exe") {
        exe.push_str(".exe");
    }
    if !(5..=255).contains(&exe.chars().count()) || exe.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
        return None;
    }
    let pick = |name: &str, allowed: &[&str]| raw[name].as_str().filter(|v| allowed.contains(v)).map(String::from);
    let mut cpus: Vec<u32> = raw["cpus"].as_array().into_iter().flatten().filter_map(|c| c.as_u64()?.try_into().ok()).collect();
    cpus.sort_unstable();
    cpus.dedup();
    Some(Rule {
        exe,
        enabled: raw["enabled"] != false,
        priority: pick("priority", &["idle", "below_normal", "normal", "above_normal", "high"]),
        io: pick("io", &["very_low", "low", "normal"]),
        gpu: pick("gpu", &["below_normal", "normal", "above_normal", "high"]),
        cpus: Some(cpus).filter(|c| !c.is_empty()),
    })
}

fn load() -> State {
    let raw: Vec<Value> = read_json(&data_dir().join("program-rules.json")).unwrap_or_default();
    let rules = raw.iter().filter_map(parse).filter(|r| !procs::is_protected(&r.exe)).collect();
    State { rules, applied: BTreeMap::new(), watching: false }
}

/// None: the process is gone.
fn send(target: &Proc, rule: &Rule) -> Option<Failures> {
    let cpu_sets = rule.cpus.as_ref().map(|c| cpu::ids(&cpu::topology(), c));
    // An empty list would mean "all of them", the opposite of what the rule says
    let unknown = rule.cpus.as_ref().is_some_and(|c| !c.is_empty()) && cpu_sets.as_ref().is_some_and(Vec::is_empty);
    let change = Change {
        priority: rule.priority.clone(),
        io: rule.io.clone(),
        gpu: rule.gpu.clone(),
        cpu_sets: cpu_sets.filter(|_| !unknown),
    };
    let mut failures: Failures = os::apply_rule(target, &change)?.into_iter().collect();
    if unknown {
        failures.insert("cpus", "Ten procesor nie ma wątków zapisanych w regule.".into());
    }
    Some(failures)
}

impl State {
    fn active(&self, exe: &str) -> Option<&Rule> {
        self.rules.iter().find(|r| r.enabled && r.exe.eq_ignore_ascii_case(exe))
    }

    fn apply_all(&mut self) {
        let running = os::processes();
        self.applied.retain(|pid, a| running.iter().any(|p| p.pid == *pid && p.name.eq_ignore_ascii_case(&a.exe)));
        for p in &running {
            let Some(rule) = self.active(&p.name).cloned() else { continue };
            match self.applied.get_mut(&p.pid) {
                Some(a) if a.failures.contains_key("gpu") && a.gpu_attempts < GPU_ATTEMPTS => {
                    let only_gpu = Rule { priority: None, io: None, cpus: None, ..rule };
                    a.gpu_attempts += 1;
                    a.failures.remove("gpu");
                    a.failures.extend(send(p, &only_gpu).unwrap_or_default());
                }
                Some(_) => {}
                None => {
                    if let Some(failures) = send(p, &rule) {
                        self.applied.insert(p.pid, Applied { exe: rule.exe, failures, gpu_attempts: 1 });
                    }
                }
            }
        }
    }

    /// Windows does not remember earlier values, so what the rule changed goes back to the system default.
    fn undo(&mut self, rule: &Rule) {
        let normal = |v: &Option<String>| v.as_ref().map(|_| "normal".to_string());
        let back = Rule {
            priority: normal(&rule.priority),
            io: normal(&rule.io),
            gpu: normal(&rule.gpu),
            cpus: rule.cpus.as_ref().map(|_| Vec::new()),
            ..rule.clone()
        };
        let mine: Vec<u32> = self.applied.iter().filter(|(_, a)| a.exe == rule.exe).map(|(pid, _)| *pid).collect();
        for pid in mine {
            self.applied.remove(&pid);
            send(&Proc { name: rule.exe.clone(), pid }, &back);
        }
    }

    /// Swaps the rule for `exe` and carries the change over to instances already running.
    fn replace(&mut self, exe: &str, next: Option<Rule>) -> Result<(), String> {
        let mut rules: Vec<Rule> = self.rules.iter().filter(|r| r.exe != exe).cloned().collect();
        rules.extend(next);
        rules.sort_by(|a, b| a.exe.cmp(&b.exe));
        write_json(&data_dir().join("program-rules.json"), &rules).map_err(|e| e.to_string())?;
        let old = std::mem::replace(&mut self.rules, rules).into_iter().find(|r| r.exe == exe);
        if let Some(old) = old {
            self.undo(&old);
        }
        self.watch();
        Ok(())
    }

    /// Starts the watcher unless it runs already or has nothing to do.
    fn watch(&mut self) {
        if !self.rules.iter().any(|r| r.enabled) {
            return;
        }
        self.apply_all();
        if cfg!(test) || std::mem::replace(&mut self.watching, true) {
            return;
        }
        std::thread::spawn(|| {
            loop {
                std::thread::sleep(POLL);
                let more = state(|s| {
                    s.watching = s.rules.iter().any(|r| r.enabled);
                    if s.watching {
                        s.apply_all();
                    }
                    s.watching
                });
                if !more {
                    break;
                }
            }
        });
    }
}

fn state<R>(work: impl FnOnce(&mut State) -> R) -> R {
    work(STATE.l().get_or_insert_with(load))
}

pub fn init() {
    state(State::watch);
}

pub fn has_active(exe: &str) -> bool {
    state(|s| s.active(exe).is_some())
}

pub fn all() -> Vec<Value> {
    let label = |part: &str| match part {
        "priority" => "priorytet CPU",
        "io" => "priorytet dysku",
        "gpu" => "priorytet GPU",
        _ => "rdzenie",
    };
    state(|s| {
        let status = |rule: &Rule| {
            let hits: Vec<&Applied> = s.applied.values().filter(|a| a.exe == rule.exe).collect();
            let failures: Failures = hits.iter().flat_map(|a| a.failures.clone()).collect();
            let error = failures.iter().map(|(part, e)| format!("{}: {e}", label(part))).collect::<Vec<_>>().join(" ");
            let mut v = json!(rule);
            v["running"] = json!(hits.len());
            v["error"] = json!(Some(error).filter(|e| !e.is_empty()));
            v
        };
        s.rules.iter().map(status).collect()
    })
}

pub fn save(raw: &Value) -> Action {
    let Some(rule) = parse(raw) else {
        return Action::fail("Podaj nazwę pliku programu, np. gra.exe.");
    };
    let exe = rule.exe.clone();
    if procs::is_protected(&exe) {
        return Action::fail(format!("„{exe}” to część Windows, anti-cheata lub FPSMAX. Nie można dodać dla niego reguły."));
    }
    if rule.priority.is_none() && rule.io.is_none() && rule.gpu.is_none() && rule.cpus.is_none() {
        return Action::fail("Reguła niczego nie zmienia. Wybierz priorytet lub rdzenie.");
    }
    let enabled = rule.enabled;
    let saved = state(|s| s.replace(&exe, Some(rule)).map(|()| s.applied.values().any(|a| a.exe == exe)));
    let message = match saved {
        Err(e) => return Action::fail("Nie udało się zapisać reguły.").details(e),
        Ok(_) if !enabled => format!("Wyłączono regułę dla {exe}."),
        Ok(true) => format!("Zapisano i zastosowano regułę dla {exe}."),
        Ok(false) => format!("Zapisano regułę dla {exe}. Zadziała po uruchomieniu programu."),
    };
    backup::log("games", "Reguła programu", "success", &message);
    Action::ok(message)
}

pub fn delete(exe: &str) -> Action {
    if let Err(e) = state(|s| s.replace(&exe.to_lowercase(), None)) {
        return Action::fail("Nie udało się usunąć reguły.").details(e);
    }
    let message = format!("Usunięto regułę dla {exe}.");
    backup::log("games", "Reguła programu", "info", &message);
    Action::ok(message)
}

/// Idle and total time of each logical processor since boot, in ms.
pub fn cpu_times() -> Vec<Value> {
    counters::cpus().into_iter().map(|(idle, total)| json!({ "idle": idle, "total": total })).collect()
}

pub fn live_counters() -> Value {
    json!({ "net": counters::net(), "disks": counters::disks(), "cpus": cpu_times(), "at": now_ms() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    #[test]
    fn nothing_in_the_input_is_trusted() {
        let rule = parse(&json!({ "exe": " Gra ", "priority": "realtime", "io": "low", "cpus": [3, 1, 1, -2, "x"] })).unwrap();
        assert_eq!(rule, Rule { exe: "gra.exe".into(), enabled: true, priority: None, io: Some("low".into()), gpu: None, cpus: Some(vec![1, 3]) });
        for bad in [json!(null), json!({ "exe": "" }), json!({ "exe": r"C:\a.exe" }), json!({ "exe": 5 })] {
            assert!(parse(&bad).is_none());
        }
    }

    #[test]
    fn a_rule_reaches_running_programs_and_is_taken_back() {
        let _turn = fake::turn();
        *STATE.l() = None;
        let _ = std::fs::remove_file(data_dir().join("program-rules.json"));
        fake::STATE.lock().unwrap().processes = vec![("Gra.exe", 50, 0), ("inny.exe", 51, 0)];
        assert!(!save(&json!({ "exe": "lsass.exe", "priority": "idle" })).success);
        assert!(!save(&json!({ "exe": "gra.exe" })).success);

        assert!(save(&json!({ "exe": "gra.exe", "priority": "high" })).message.contains("zastosowano"));
        assert!(fake::ran("rule 50 high") && !fake::ran("rule 51"));
        assert_eq!(all()[0]["running"], 1);
        assert!(has_active("GRA.EXE"));

        assert!(delete("gra.exe").success);
        assert!(fake::ran("rule 50 normal") && all().is_empty());
    }
}
