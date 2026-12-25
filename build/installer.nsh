; The autostart task points at the installed exe, so it must not outlive it
!macro customUnInstall
  ${ifNot} ${isUpdated}
    nsExec::Exec '"$SYSDIR\schtasks.exe" /Delete /TN FPSMAX /F'
    Pop $0
  ${endIf}
!macroend
