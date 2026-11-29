; NSIS installer for the Theia Code CLI.
; Invoked from .github/workflows/release-tag.yml after the Windows binaries are built:
;   makensis -DAPPVERSION=<version> -DTARGET=<target> -DBINARY=<path> -DOUTFILE=<path> \
;     packages/cli/script/windows-installer.nsi

!ifndef APPVERSION
!define APPVERSION "dev"
!endif
!ifndef TARGET
!define TARGET "x64"
!endif
!ifndef BINARY
!define BINARY "opencode.exe"
!endif
!ifndef OUTFILE
!define OUTFILE "theiacode-setup.exe"
!endif

Name "Theia Code ${APPVERSION} (${TARGET})"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Theia Code"
RequestExecutionLevel user
Unicode true
SetCompressor /SOLID lzma

Section "Install"
  SetOutPath "$INSTDIR"
  File "${BINARY}"
  CreateShortCut "$SMPROGRAMS\Theia Code\Theia Code.lnk" "$INSTDIR\opencode.exe"

  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TheiaCode" "DisplayName" "Theia Code"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TheiaCode" "DisplayVersion" "${APPVERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TheiaCode" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TheiaCode" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TheiaCode" "NoRepair" 1
  WriteUninstaller "$INSTDIR\uninstall.exe"
SectionEnd

Section "Uninstall"
  Delete "$INSTDIR\opencode.exe"
  Delete "$INSTDIR\uninstall.exe"
  Delete "$SMPROGRAMS\Theia Code\Theia Code.lnk"
  RMDir "$SMPROGRAMS\Theia Code"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TheiaCode"
SectionEnd
