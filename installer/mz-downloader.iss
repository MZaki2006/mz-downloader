; MZ Downloader Windows Installer (Inno Setup 6/7)
; Per-user install by default (no admin rights required), folder picker enabled,
; preserves existing data/settings/history/token on upgrade, and registers a clean uninstaller.

#ifndef AppVersion
  #define AppVersion "1.0.2"
#endif

#ifndef StageDir
  #define StageDir "..\release-dist\installer-stage"
#endif

#ifndef OutputDir
  #define OutputDir "..\release-dist"
#endif

#define AppName "MZ Downloader"
#define AppPublisher "Mohamed Zaki (MZaki2006)"
#define AppURL "https://github.com/MZaki2006/mz-downloader"
#define AppExeName "MZ Downloader.exe"
#define ServiceExeName "mz-service.exe"

[Setup]
AppId={{7F4B2C91-3D8E-4A65-B1C2-9E0F8D7A6B5C}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} v{#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
AppSupportURL={#AppURL}/issues
AppUpdatesURL={#AppURL}/releases
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableDirPage=no
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
LicenseFile=..\LICENSE
SetupIconFile=..\apps\desktop\assets\icon.ico
UninstallDisplayIcon={app}\resources\app\assets\icon.ico
UninstallDisplayName={#AppName}
OutputDir={#OutputDir}
OutputBaseFilename=MZ-Downloader-Setup-v{#AppVersion}-win-x64
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
CloseApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "startup"; Description: "Start MZ Downloader background tray service with Windows (recommended)"; GroupDescription: "Background Service:"

[Files]
; StageDir is prepared by scripts\build-installer.ps1 and verified to contain ZERO data\ or config.json
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\assets\icon.ico"
Name: "{autoprograms}\{#AppName}\Uninstall {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\assets\icon.ico"; Tasks: desktopicon

[Registry]
; Start-with-Windows for the tiny native Go service only (if selected)
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "MZDownloaderService"; ValueData: """{app}\{#ServiceExeName}"""; Tasks: startup
; Chrome & Edge Native Messaging Host registration for the chosen install folder
Root: HKCU; Subkey: "Software\Google\Chrome\NativeMessagingHosts\com.mz.downloader.host"; ValueType: string; ValueName: ""; ValueData: "{app}\native-host\com.mz.downloader.host.json"
Root: HKCU; Subkey: "Software\Microsoft\Edge\NativeMessagingHosts\com.mz.downloader.host"; ValueType: string; ValueName: ""; ValueData: "{app}\native-host\com.mz.downloader.host.json"

[Run]
; Initialize per-install data\ and fresh 64-char token (preserves existing data\ and token on upgrade)
Filename: "{app}\{#ServiceExeName}"; Parameters: "--first-run-init"; WorkingDir: "{app}"; Flags: runhidden waituntilterminated
; Start the lightweight background service (interactive installs)
Filename: "{app}\{#ServiceExeName}"; WorkingDir: "{app}"; Flags: nowait skipifsilent
; Offer to launch MZ Downloader UI on the final screen
Filename: "{app}\{#AppExeName}"; Description: "Launch {#AppName}"; WorkingDir: "{app}"; Flags: nowait postinstall skipifsilent

[Code]
var
  ExtInstructionsLabel: TNewStaticText;
  OpenExtFolderBtn: TNewButton;

procedure StopRunningProcesses();
var
  ResultCode: Integer;
begin
  Exec('taskkill.exe', '/F /IM mz-service.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill.exe', '/F /IM "MZ Downloader.exe"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(400);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningProcesses();
  Result := '';
end;

function EscapeJsonPath(const S: String): String;
var
  R: String;
begin
  R := S;
  StringChangeEx(R, '\', '\\', True);
  StringChangeEx(R, '"', '\"', True);
  Result := R;
end;

procedure WriteNativeHostManifest();
var
  NativeDir, ManifestPath, BatPath, JsonContent: String;
  ExistingJson: AnsiString;
begin
  NativeDir := ExpandConstant('{app}\native-host');
  ForceDirectories(NativeDir);
  ManifestPath := NativeDir + '\com.mz.downloader.host.json';
  BatPath := NativeDir + '\mz-native-host.bat';

  // Preserve an existing manifest if user already registered their real 32-char Extension ID
  if FileExists(ManifestPath) then
  begin
    if LoadStringFromFile(ManifestPath, ExistingJson) then
    begin
      if (Pos('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', String(ExistingJson)) = 0) and (Pos('chrome-extension://', String(ExistingJson)) > 0) then
      begin
        Exit;
      end;
    end;
  end;

  JsonContent :=
    '{' + #13#10 +
    '  "name": "com.mz.downloader.host",' + #13#10 +
    '  "description": "MZ Downloader Native Messaging Host",' + #13#10 +
    '  "path": "' + EscapeJsonPath(BatPath) + '",' + #13#10 +
    '  "type": "stdio",' + #13#10 +
    '  "allowed_origins": [' + #13#10 +
    '    "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"' + #13#10 +
    '  ]' + #13#10 +
    '}' + #13#10;
  SaveStringToFile(ManifestPath, JsonContent, False);
end;

procedure OpenExtFolderBtnClick(Sender: TObject);
var
  ErrCode: Integer;
begin
  ShellExec('open', 'explorer.exe', '"' + ExpandConstant('{app}\extension') + '"', '', SW_SHOWNORMAL, ewNoWait, ErrCode);
end;

procedure InitializeWizard();
begin
  ExtInstructionsLabel := TNewStaticText.Create(WizardForm.FinishedPage);
  ExtInstructionsLabel.Parent := WizardForm.FinishedPage;
  ExtInstructionsLabel.Left := WizardForm.FinishedLabel.Left;
  ExtInstructionsLabel.Top := WizardForm.FinishedLabel.Top + WizardForm.FinishedLabel.Height + ScaleY(34);
  ExtInstructionsLabel.Width := WizardForm.FinishedLabel.Width;
  ExtInstructionsLabel.Height := ScaleY(96);
  ExtInstructionsLabel.WordWrap := True;
  ExtInstructionsLabel.AutoSize := False;
  ExtInstructionsLabel.Caption :=
    'Browser Extension (Chrome / Edge):' + #13#10 +
    '1. Open chrome://extensions (or edge://extensions)' + #13#10 +
    '2. Enable "Developer mode" (top-right)' + #13#10 +
    '3. Click "Load unpacked" and choose the installed extension folder:';

  OpenExtFolderBtn := TNewButton.Create(WizardForm.FinishedPage);
  OpenExtFolderBtn.Parent := WizardForm.FinishedPage;
  OpenExtFolderBtn.Left := WizardForm.FinishedLabel.Left;
  OpenExtFolderBtn.Top := ExtInstructionsLabel.Top + ExtInstructionsLabel.Height + ScaleY(4);
  OpenExtFolderBtn.Width := ScaleX(190);
  OpenExtFolderBtn.Height := ScaleY(26);
  OpenExtFolderBtn.Caption := 'Open Extension Folder';
  OpenExtFolderBtn.OnClick := @OpenExtFolderBtnClick;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = wpFinished then
  begin
    ExtInstructionsLabel.Caption :=
      'Browser Extension (Chrome / Edge):' + #13#10 +
      '1. Open chrome://extensions (or edge://extensions)' + #13#10 +
      '2. Enable "Developer mode" (top-right)' + #13#10 +
      '3. Click "Load unpacked" and select:' + #13#10 +
      ExpandConstant('{app}\extension');
    // Place the Launch checkbox cleanly below our button
    WizardForm.RunList.Top := OpenExtFolderBtn.Top + OpenExtFolderBtn.Height + ScaleY(12);
    WizardForm.RunList.Height := ScaleY(44);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    WriteNativeHostManifest();
  end;
end;

function HasCmdSwitch(const SwitchName: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
  begin
    if CompareText(ParamStr(I), SwitchName) = 0 then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

procedure RemoveRegValueIfMatchesApp(const RootKey: Integer; const SubKey, ValueName, AppDir: String);
var
  CurVal: String;
begin
  if RegQueryStringValue(RootKey, SubKey, ValueName, CurVal) then
  begin
    if Pos(Lowercase(AppDir), Lowercase(CurVal)) > 0 then
    begin
      RegDeleteValue(RootKey, SubKey, ValueName);
    end;
  end;
end;

procedure RemoveRegKeyIfMatchesApp(const RootKey: Integer; const SubKey, AppDir: String);
var
  CurVal: String;
begin
  if RegQueryStringValue(RootKey, SubKey, '', CurVal) then
  begin
    if Pos(Lowercase(AppDir), Lowercase(CurVal)) > 0 then
    begin
      RegDeleteKeyIncludingSubkeys(RootKey, SubKey);
    end;
  end;
end;

function InitializeUninstall(): Boolean;
begin
  StopRunningProcesses();
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppDir, DataDir, ExtCfg: String;
  DeleteData: Boolean;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    AppDir := ExpandConstant('{app}');
    DataDir := AppDir + '\data';
    ExtCfg := AppDir + '\extension\config.json';

    // Clean up startup & native messaging host keys only if they point to THIS install folder
    RemoveRegValueIfMatchesApp(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'MZDownloaderService', AppDir);
    RemoveRegKeyIfMatchesApp(HKCU, 'Software\Google\Chrome\NativeMessagingHosts\com.mz.downloader.host', AppDir);
    RemoveRegKeyIfMatchesApp(HKCU, 'Software\Microsoft\Edge\NativeMessagingHosts\com.mz.downloader.host', AppDir);

    // Remove generated native host manifest
    DeleteFile(AppDir + '\native-host\com.mz.downloader.host.json');
    RemoveDir(AppDir + '\native-host');

    // Ask whether to keep or delete app data (NEVER touches user's downloaded files)
    if DirExists(DataDir) or FileExists(ExtCfg) then
    begin
      DeleteData := False;
      if UninstallSilent then
      begin
        DeleteData := HasCmdSwitch('/DELETEDATA');
      end
      else
      begin
        DeleteData :=
          MsgBox(
            'Do you also want to delete MZ Downloader app data (settings, history, and local token)?' + #13#10 + #13#10 +
            'Your downloaded files will NOT be deleted.',
            mbConfirmation,
            MB_YESNO or MB_DEFBUTTON2
          ) = IDYES;
      end;

      if DeleteData then
      begin
        DelTree(DataDir, True, True, True);
        DeleteFile(ExtCfg);
        DeleteFile(AppDir + '\resources\extension\config.json');
        RemoveDir(AppDir + '\resources\extension');
        RemoveDir(AppDir + '\resources');
        RemoveDir(AppDir + '\extension');
        RemoveDir(AppDir);
      end;
    end
    else
    begin
      RemoveDir(AppDir + '\extension');
      RemoveDir(AppDir);
    end;
  end;
end;
