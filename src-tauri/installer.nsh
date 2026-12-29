; Versions up to 2.2.0-beta.2 were built with Electron and registered under this key
!define ELECTRON_KEY "aa090c3c-c1d3-5bab-a6c2-fd3db6cc419a"

; FPSMAX needs administrator rights, which the installer already has
Function RunElevated
  Exec '"$INSTDIR\FPSMAX.exe"'
FunctionEnd

!macro NSIS_HOOK_PREFINISHPAGE
  !undef MUI_FINISHPAGE_RUN_FUNCTION
  !define MUI_FINISHPAGE_RUN_FUNCTION RunElevated
!macroend

!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $R0 HKLM "Software\${ELECTRON_KEY}" "InstallLocation"
  ${If} $R0 != ""
  ${AndIf} ${FileExists} "$R0\Uninstall FPSMAX.exe"
    ; --updated keeps the autostart task; user data stays in any case
    SetOutPath $TEMP
    InitPluginsDir
    CopyFiles /SILENT "$R0\Uninstall FPSMAX.exe" "$PLUGINSDIR\old-uninstaller.exe"
    StrCpy $R1 0
    ${Do}
      IntOp $R1 $R1 + 1
      ExecWait '"$PLUGINSDIR\old-uninstaller.exe" /allusers /S --updated _?=$R0' $R2
      ${If} $R2 = 0
      ${OrIf} $R1 > 4
        ${ExitDo}
      ${EndIf}
      Sleep 1000
    ${Loop}
    ${If} $R2 <> 0
      ; The old uninstaller puts its files back when one of them is in use
      SetErrorLevel 2
      Abort "Nie udało się usunąć poprzedniej wersji FPSMAX. Zamknij program i spróbuj ponownie."
    ${EndIf}
    SetOutPath $INSTDIR
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Passed by the updater, in this version and in the ones built with Electron
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--force-run" $R1
  ${IfNot} ${Errors}
    Call RunElevated
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  RMDir /r "$INSTDIR\update"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    ; The autostart task points at the installed exe, so it must not outlive it
    nsExec::Exec '"$SYSDIR\schtasks.exe" /Delete /TN FPSMAX /F'
    Pop $0
    ${If} $DeleteAppDataCheckboxState = 1
      SetShellVarContext current
      RMDir /r "$APPDATA\FPSMAX"
    ${EndIf}
  ${EndIf}
!macroend
