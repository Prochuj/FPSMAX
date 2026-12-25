import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Gamepad2,
  HardDrive,
  ShieldCheck,
  ScanSearch,
  Wifi,
  X,
} from 'lucide-react';
import { cn } from '../lib/format';
import type { SetupGoalId } from '../lib/impact-store';
import { Button } from './ui';

export interface SetupWizardModalProps {
  open: boolean;
  isAdmin: boolean;
  initialGoal?: SetupGoalId | null;
  onClose: () => void;
  onComplete: (options: {
    goal: SetupGoalId;
    createRestorePoint: boolean;
  }) => Promise<void> | void;
}

const GOALS: {
  id: SetupGoalId;
  title: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  {
    id: 'gaming',
    title: 'Gry i FPS',
    description: 'Maksymalna płynność, niższy input lag i stabilne 1% low w grach.',
    icon: Gamepad2,
  },
  {
    id: 'cleanup',
    title: 'Porządek na dysku',
    description: 'Bezpieczne odzyskanie gigabajtów z plików TEMP, przeglądarek i shaderów.',
    icon: HardDrive,
  },
  {
    id: 'network',
    title: 'Internet i ping',
    description: 'Najszybszy serwer DNS i optymalizacje sieci pod stabilny ping.',
    icon: Wifi,
  },
  {
    id: 'complete',
    title: 'Kompleksowo',
    description: 'Pełny Inteligentny Skan: wydajność, dysk, sieć i bezpieczeństwo naraz.',
    icon: ScanSearch,
  },
];

export function SetupWizardModal({
  open,
  isAdmin,
  initialGoal,
  onClose,
  onComplete,
}: SetupWizardModalProps) {
  const [step, setStep] = useState<1 | 2>(1);
  const [selectedGoal, setSelectedGoal] = useState<SetupGoalId>(
    initialGoal ?? 'complete'
  );
  const [createRestore, setCreateRestore] = useState<boolean>(isAdmin);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setSelectedGoal(initialGoal ?? 'complete');
    setCreateRestore(isAdmin);
    setRunning(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, initialGoal, isAdmin, onClose, running]);

  if (!open) return null;

  const activeGoalMeta = GOALS.find((g) => g.id === selectedGoal) ?? GOALS[3];

  const handleFinish = async () => {
    setRunning(true);
    try {
      await onComplete({
        goal: selectedGoal,
        createRestorePoint: createRestore && isAdmin,
      });
    } finally {
      setRunning(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      onClick={() => {
        if (!running) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="wizard-modal-title"
    >
      <div
        className="animate-modal-enter w-full max-w-xl rounded-2xl glass-strong p-7"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="text-[13px] text-[var(--text-muted)]">
              Krok {step} z 2
            </div>
            <h2
              id="wizard-modal-title"
              className="mt-1 text-xl font-semibold tracking-tight text-[var(--text-primary)]"
            >
              {step === 1
                ? 'Na czym zależy Ci najbardziej?'
                : 'Bezpieczny start optymalizacji'}
            </h2>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            aria-label="Zamknij"
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors duration-150 hover:bg-white/[0.06] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {step === 1 ? (
          <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {GOALS.map((goal) => {
              const Icon = goal.icon;
              const selected = selectedGoal === goal.id;
              return (
                <button
                  key={goal.id}
                  type="button"
                  onClick={() => setSelectedGoal(goal.id)}
                  className={cn(
                    'flex flex-col items-start gap-2 rounded-2xl border p-4 text-left transition-colors duration-150',
                    selected
                      ? 'border-[rgba(var(--accent-rgb),0.5)] bg-[rgba(var(--accent-rgb),0.1)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]'
                  )}
                >
                  <div className="flex w-full items-center justify-between">
                    <div
                      className={cn(
                        'flex h-9 w-9 items-center justify-center rounded-xl',
                        selected
                          ? 'bg-[rgba(var(--accent-rgb),0.2)] text-[var(--accent-soft)]'
                          : 'bg-white/[0.05] text-[var(--text-secondary)]'
                      )}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    {selected && (
                      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)]">
                        <Check className="h-3.5 w-3.5" />
                      </span>
                    )}
                  </div>
                  <div className="text-[15px] font-medium text-[var(--text-primary)]">
                    {goal.title}
                  </div>
                  <p className="text-[13.5px] leading-relaxed text-[var(--text-secondary)]">
                    {goal.description}
                  </p>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="mt-6 flex flex-col gap-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
              <div className="text-sm text-[var(--text-muted)]">Wybrany cel</div>
              <div className="mt-1 text-base font-medium text-[var(--text-primary)]">
                {activeGoalMeta.title}
              </div>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">
                {activeGoalMeta.description}
              </p>
            </div>

            <label
              className={cn(
                'flex items-start gap-3.5 rounded-2xl border p-4 transition-colors duration-150',
                isAdmin
                  ? 'cursor-pointer border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]'
                  : 'opacity-65 border-[var(--border-subtle)] bg-[var(--bg-canvas)]'
              )}
            >
              <input
                type="checkbox"
                checked={createRestore && isAdmin}
                disabled={!isAdmin || running}
                onChange={(e) => setCreateRestore(e.target.checked)}
                className="mt-1 h-4 w-4 accent-[var(--accent)]"
              />
              <div className="flex-1">
                <div className="flex items-center gap-2 text-[15px] font-medium text-[var(--text-primary)]">
                  <ShieldCheck className="h-4 w-4 text-[var(--accent-soft)]" />
                  Utwórz punkt przywracania Windows przed zmianami
                </div>
                <p className="mt-1 text-[13.5px] text-[var(--text-secondary)]">
                  {isAdmin
                    ? 'Zalecane dla pełnego spokoju. FPSMAX dodatkowo zapisuje własne kopie każdej zmiany.'
                    : 'Dostępne po uruchomieniu aplikacji jako Administrator. Kopie zapasowe FPSMAX działają zawsze.'}
                </p>
              </div>
            </label>
          </div>
        )}

        <div className="mt-7 flex items-center justify-between gap-3">
          {step === 2 ? (
            <Button
              variant="ghost"
              size="md"
              disabled={running}
              onClick={() => setStep(1)}
            >
              <ArrowLeft className="h-4 w-4" />
              Wstecz
            </Button>
          ) : (
            <Button variant="ghost" size="md" onClick={onClose}>
              Pomiń
            </Button>
          )}

          {step === 1 ? (
            <Button variant="primary" size="md" onClick={() => setStep(2)}>
              Dalej
              <ArrowRight className="h-4 w-4" />
            </Button>
          ) : (
            <Button
              variant="primary"
              size="md"
              loading={running}
              onClick={handleFinish}
            >
              <ScanSearch className="h-4 w-4" />
              {selectedGoal === 'complete'
                ? 'Uruchom Inteligentny Skan'
                : 'Rozpocznij teraz'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
