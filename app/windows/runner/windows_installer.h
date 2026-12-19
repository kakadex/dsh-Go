#ifndef RUNNER_WINDOWS_INSTALLER_H_
#define RUNNER_WINDOWS_INSTALLER_H_

#include <windows.h>

#include <cstdint>
#include <string>

namespace windows_installer {

struct InstallInfo {
  bool installed = false;
  std::wstring exe_path;
  std::wstring install_dir;
  int64_t free_bytes = 0;
};

struct LaunchResult {
  bool ok = false;
  std::string error_code;
  std::string error_message;
};

struct InspectResult {
  bool valid = false;
  bool signature_valid = false;
  std::string version_name;
};

// Reads HKCU\Software\Microsoft\Windows\CurrentVersion\Run\DSHGo.
bool GetAutoStart();

// Writes or removes HKCU\Software\Microsoft\Windows\CurrentVersion\Run\DSHGo.
bool SetAutoStart(bool enabled, const std::wstring& exe_path);

// Resolves install directory, marker presence, and available disk space.
InstallInfo GetInstallInfo(const std::wstring& exe_path);

// Validates a downloaded Inno Setup installer (.exe with PE MZ header) and
// launches it detached from the running app. The file must carry a valid
// Authenticode signature from a trusted publisher; unsigned updates are refused.
LaunchResult LaunchInstaller(const std::wstring& installer_path,
                             bool silent,
                             const std::wstring& install_dir);

// Real checks for a downloaded desktop installer: PE, Authenticode trust, and
// the ProductVersion resource.
InspectResult InspectInstaller(const std::wstring& installer_path);

// Opens Windows Explorer with |target_path| selected (used for portable zip
// update handoff).
LaunchResult RevealInExplorer(const std::wstring& target_path);

}  // namespace windows_installer

#endif  // RUNNER_WINDOWS_INSTALLER_H_
