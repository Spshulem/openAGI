; Per-user installer for the native OpenAGI Windows client.
; Built in CI by .github/workflows/windows-native.yml:
;   ISCC /DAppVersion=x.y.z /DSourceDir=<publish dir> /O<out dir> OpenAGI.iss
; Per-user (no admin prompt), matching the portable runtime's no-admin promise.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\artifacts\publish\win-x64"
#endif

[Setup]
AppId={{6C1D7E52-4B0B-4E5E-9E0A-0A9C3B1F7A11}
AppName=OpenAGI
AppVersion={#AppVersion}
VersionInfoVersion={#AppVersion}.0
VersionInfoCompany=OpenAGI
AppPublisher=OpenAGI
AppPublisherURL=https://github.com/Spshulem/openAGI
DefaultDirName={localappdata}\Programs\OpenAGI
UsePreviousAppDir=yes
DefaultGroupName=OpenAGI
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputBaseFilename=OpenAGI-Setup-x64
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayIcon={app}\OpenAGI.exe
CloseApplications=yes
#ifdef SignedRelease
SignTool=openagi
SignedUninstaller=yes
#endif

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\OpenAGI"; Filename: "{app}\OpenAGI.exe"
Name: "{autodesktop}\OpenAGI"; Filename: "{app}\OpenAGI.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\OpenAGI.exe"; Description: "{cm:LaunchProgram,OpenAGI}"; Flags: nowait postinstall skipifsilent
