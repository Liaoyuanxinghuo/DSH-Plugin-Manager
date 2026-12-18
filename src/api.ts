// API 封装：调用 Tauri 后端命令
import { invoke } from "@tauri-apps/api/core";
import type {
  BrowserInfo,
  ComplementCopyItem,
  DshEnv,
  PackExportResult,
  PackImportResult,
  PackMarketEntry,
  PackVersionInfo,
  SessionVocabInfo,
  SessionScanResult,
  SessionFixResult,
  SessionTruncateResult,
  SessionRollbackResult,
  SessionBackupEntry,
  SessionRestoreResult,
  PackPeekResult,
  ProfileManifest,
  ProfileNotesMap,
  DshStatus,
  EnvPaths,
  ExportResult,
  ImportResult,
  CreateProfileResult,
  DepIssue,
  JunkEntry,
  Settings,
  DshVersionInfo,
  DshInstallResult,
  InstallOutcome,
  MarketCatalog,
  NpmPackageInfo,
  NpmSearchHit,
  OrphanProcess,
  PeerIssue,
  PluginInfo,
  PluginUpdate,
  OfficialPluginInfo,
  ProfileInfo,
  RunningProcess,
  OfficialDesktopStatus,
  DesktopRollbackVersion,
  ScanDirEntry,
  StartResult,
  UpdateInfo,
} from "./types";

import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";

export const api = {
  scanEnvs: () => invoke<DshEnv[]>("scan_envs"),
  scanEnvsLive: () => invoke<void>("scan_envs_live"),
  addManualEnv: (name: string, command: string) =>
    invoke<DshEnv>("add_manual_env", { name, command }),
  removeManualEnv: (id: string) =>
    invoke<void>("remove_manual_env", { id }),
  // 在线插件（M2）
  npmSearch: (query: string) => invoke<NpmSearchHit[]>("npm_search_cmd", { query }),
  npmPackageInfo: (name: string) => invoke<NpmPackageInfo>("npm_package_info_cmd", { name }),
  checkCompat: (name: string, version: string, runtimeVersion: string) =>
    invoke<PeerIssue[]>("check_compat_cmd", { name, version, runtimeVersion }),
  installPlugin: (envId: string, profile: string, profilesDir: string, spec: string) =>
    invoke<InstallOutcome>("install_plugin_cmd", { envId, profile, profilesDirStr: profilesDir, spec }),
  installLocalPlugin: (envId: string, profile: string, profilesDir: string, path: string) =>
    invoke<InstallOutcome>("install_local_plugin_cmd", { envId, profile, profilesDirStr: profilesDir, path }),
  removePlugin: (envId: string, profile: string, profilesDir: string, name: string) =>
    invoke<InstallOutcome>("remove_plugin_cmd", { envId, profile, profilesDirStr: profilesDir, name }),
  allowVersion: (envId: string, profile: string, profilesDir: string, pkgSpec: string) =>
    invoke<InstallOutcome>("allow_version_cmd", { envId, profile, profilesDirStr: profilesDir, pkgSpec }),
  disallowVersion: (envId: string, profile: string, profilesDir: string, pkgSpec: string) =>
    invoke<InstallOutcome>("disallow_version_cmd", { envId, profile, profilesDirStr: profilesDir, pkgSpec }),
  // 插件市场目录
  marketCatalog: (force = false) => invoke<MarketCatalog>("market_catalog_cmd", { force }),
  // 修复 pnpm 构建白名单（git 源插件）
  fixBuildPermit: (envId: string, profile: string, packages: string[]) =>
    invoke<string[]>("fix_build_permit_cmd", { envId, profile, packages }),
  // 扫描目录
  addScanDir: (path: string) => invoke<ScanDirEntry>("add_scan_dir", { path }),
  removeScanDir: (id: string) => invoke<void>("remove_scan_dir", { id }),
  listScanDirs: () => invoke<ScanDirEntry[]>("list_scan_dirs"),
  // 扫描 dsh 本体（返回新添加的环境）
  addDshScanDir: (path: string) => invoke<DshEnv[]>("add_dsh_scan_dir", { path }),
  getEnv: (envId: string) => invoke<DshEnv | null>("get_env", { envId }),
  listAllProfiles: () => invoke<ProfileInfo[]>("list_all_profiles"),
  /** 增量扫描单个 profiles 目录（空 = 默认 ~/.dsh/profiles） */
  listProfilesFromDir: (path: string) =>
    invoke<ProfileInfo[]>("list_profiles_from_dir", { path }),
  /** 流式扫描：扫到一个 profile 就事件 profile-found，结束 profiles-scan-done */
  scanProfilesLive: (paths: string[]) =>
    invoke<void>("scan_profiles_live", { paths }),
  listProfiles: (envId: string) =>
    invoke<ProfileInfo[]>("list_profiles", { envId }),
  listPlugins: (envId: string, profile: string, profilesDir: string) =>
    invoke<PluginInfo[]>("list_plugins", { envId, profile, profilesDirStr: profilesDir }),
  /** 官方自带插件（官方组合包 insert 行） */
  listOfficialPlugins: (envId: string, profile: string, profilesDir: string) =>
    invoke<OfficialPluginInfo[]>("list_official_plugins", { envId, profile, profilesDirStr: profilesDir }),
  /** 启停官方自带插件（写 profile 的 cordis.patch.yml） */
  setOfficialPluginEnabled: (
    envId: string,
    profile: string,
    profilesDir: string,
    rowId: string,
    moduleName: string,
    enabled: boolean,
  ) =>
    invoke<void>("set_official_plugin_enabled_cmd", {
      envId,
      profile,
      profilesDirStr: profilesDir,
      rowId,
      moduleName,
      enabled,
    }),
  /** 启用 / 停用整个官方组合包（改 dsh.profile.bundles） */
  setOfficialBundleEnabled: (envId: string, profile: string, profilesDir: string, bundle: string, enabled: boolean) =>
    invoke<void>("set_official_bundle_enabled_cmd", {
      envId,
      profile,
      profilesDirStr: profilesDir,
      bundle,
      enabled,
    }),
  // M3 插件管理
  setPluginEnabled: (envId: string, profile: string, profilesDir: string, packageName: string, enabled: boolean) =>
    invoke<string[]>("set_plugin_enabled_cmd", { envId, profile, profilesDirStr: profilesDir, packageName, enabled }),
  checkUpdates: (envId: string, profile: string, profilesDir: string) =>
    invoke<PluginUpdate[]>("check_updates_cmd", { envId, profile, profilesDirStr: profilesDir }),
  startDsh: (envId: string, profile: string, profilesDir: string, port?: number) => {
    const args: Record<string, unknown> = { envId, profile, profilesDirStr: profilesDir };
    if (port !== undefined) args.port = port;
    return invoke<StartResult>("start_dsh_cmd", args);
  },
  stopDsh: (envId: string, profile: string, profilesDir: string) =>
    invoke<void>("stop_dsh_cmd", { envId, profile, profilesDirStr: profilesDir }),
  dshStatus: (envId: string, profile: string, profilesDir: string) =>
    invoke<DshStatus>("dsh_status", { envId, profile, profilesDirStr: profilesDir }),
  listRunning: () => invoke<RunningProcess[]>("list_running_cmd"),
  /** 查找目标 env×profile 的孤儿 node 进程（同 bin.js + 同 profile，不在运行表） */
  findOrphanNodes: (envId: string, profile: string) =>
    invoke<OrphanProcess[]>("find_orphan_nodes_cmd", { envId, profile }),
  /** 清理用户确认的孤儿进程（返回清理失败的 PID） */
  killOrphans: (pids: number[]) => invoke<number[]>("kill_orphans_cmd", { pids }),
  /** 停止全部运行中的 DSH（关闭软件前用）；返回停止失败项 */
  /** 官方桌面版客户端状态探测与控制 */
  getOfficialDesktopStatus: () =>
    invoke<OfficialDesktopStatus>("get_official_desktop_status_cmd"),
  /** 手动添加/清除官方桌面端额外扫描目录（dir 为空表示清除；自动检测始终保留） */
  setOfficialDesktopDir: (dir?: string | null) =>
    invoke<OfficialDesktopStatus>("set_official_desktop_dir_cmd", { dir: dir ?? null }),
  startOfficialDesktop: (customExe?: string) =>
    invoke<number>("start_official_desktop_cmd", { customExe }),
  stopOfficialDesktop: () =>
    invoke<void>("stop_official_desktop_cmd"),
  /** 官方桌面端可回退的历史版本列表 */
  listOfficialDesktopRollbackVersions: () =>
    invoke<DesktopRollbackVersion[]>("list_official_desktop_rollback_versions_cmd"),
  /** 回退官方桌面端到指定历史版本（返回回退后的版本号） */
  rollbackOfficialDesktop: (targetVersion: string) =>
    invoke<string>("rollback_official_desktop_cmd", { targetVersion }),
  stopAllDsh: () => invoke<string[]>("stop_all_dsh_cmd"),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  openUrl: (url: string) => invoke<void>("open_url_cmd", { url }),
  /** 切换 WebView DevTools（F12 / Ctrl+Shift+I）；release 构建也启用（tauri devtools feature） */
  toggleDevtools: () => invoke<void>("toggle_devtools"),
  /** 打开 DSH web 界面：后端提取带 token 的地址；未就绪则后台等待并自动打开。
   *  browserExe：浏览器下拉框选中的 exe（空串 = 系统默认）。 */
  openDshWeb: (envId: string, profile: string, profilesDir: string, browserExe = "") =>
    invoke<string>("open_dsh_web_cmd", { envId, profile, profilesDirStr: profilesDir, browserExe }),
  /** 枚举已安装浏览器（第一项系统默认，带图标 data URL） */
  listBrowsers: () => invoke<BrowserInfo[]>("list_browsers_cmd"),
  getEnvPaths: (envId: string, profile: string, profilesDir: string) =>
    invoke<EnvPaths>("get_env_paths", { envId, profile, profilesDirStr: profilesDir }),
  // profile 导出/导入
  exportProfile: (
    envId: string,
    profile: string,
    profilesDir: string,
    targetPath: string,
    excludeNodeModules: boolean,
  ) => invoke<ExportResult>("export_profile_cmd", { envId, profile, profilesDirStr: profilesDir, targetPath, excludeNodeModules }),
  importProfile: (envId: string, zipPath: string, profilesDir: string) =>
    invoke<ImportResult>("import_profile_cmd", { envId, zipPath, profilesDirStr: profilesDir }),
  openDevTools: () => invoke<void>("open_devtools_cmd"),
  cloneProfile: (envId: string, profile: string, profilesDir: string) =>
    invoke<{ name: string; skipped: number; files: number }>("clone_profile_cmd", { envId, profile, profilesDirStr: profilesDir }),
  createProfile: (envId: string, name: string, profilesDir: string) =>
    invoke<CreateProfileResult>("create_profile_cmd", { envId, name, profilesDirStr: profilesDir }),
  deleteProfile: (envId: string, name: string, profilesDir: string) =>
    invoke<void>("delete_profile_cmd", { envId, name, profilesDirStr: profilesDir }),
  /** 重命名 profile（目录 rename + package.json 同步 + 备注迁移；运行中后端拒绝） */
  renameProfile: (envId: string, oldName: string, newName: string, profilesDir: string) =>
    invoke<string>("rename_profile_cmd", { envId, oldName, newName, profilesDirStr: profilesDir }),
  // M4 依赖健康 / 残留清理 / 诊断
  checkDeps: (envId: string, profile: string, profilesDir: string) =>
    invoke<DepIssue[]>("check_deps_cmd", { envId, profile, profilesDirStr: profilesDir }),
  fixDeps: (envId: string, profile: string, profilesDir: string) =>
    invoke<InstallOutcome>("fix_deps_cmd", { envId, profile, profilesDirStr: profilesDir }),
  scanJunk: (envId: string, profile: string, profilesDir: string) =>
    invoke<JunkEntry[]>("scan_junk_cmd", { envId, profile, profilesDirStr: profilesDir }),
  cleanJunk: (envId: string, profile: string, profilesDir: string, names: string[]) =>
    invoke<string[]>("clean_junk_cmd", { envId, profile, profilesDirStr: profilesDir, names }),
  // M5 设置 / DSH 下载
  getSettings: () => invoke<Settings>("get_settings_cmd"),
  checkUpdate: () => invoke<UpdateInfo>("check_update_cmd"),
  /** 便携运行时是否已就绪（runtime 内 Node24+ + pnpm） */
  checkPortableRuntime: () => invoke<boolean>("check_portable_runtime_cmd"),
  /** 初始化便携环境（Node LTS + pnpm + 便携 Git，不改系统 PATH） */
  initPortableRuntime: () => invoke<string>("init_portable_runtime_cmd"),
  /** Git 来源："system"（系统已有）/ "portable"（便携 MinGit）/ "none"（缺，需初始化） */
  checkPortableGit: () => invoke<string>("check_portable_git_cmd"),
  downloadUpdate: (version: string) => invoke<string>("download_update_cmd", { version }),
  launchInstallerAndExit: (path: string) => invoke<void>("launch_installer_and_exit_cmd", { path }),
  sessionVocab: (envId: string) =>
    invoke<SessionVocabInfo[]>("session_vocab_cmd", { envId }),
  sessionScan: (envId: string, targetVersion: string, customDir?: string) =>
    invoke<SessionScanResult>("session_scan_cmd", { envId, targetVersion, customDir }),
  sessionFix: (envId: string, targetVersion: string, paths: string[]) =>
    invoke<SessionFixResult>("session_fix_cmd", { envId, targetVersion, paths }),
  /** 截断回滚（破坏性兜底）：删除第一个未知事件及其后全部内容，仅修复无效时用 */
  sessionTruncate: (envId: string, targetVersion: string, paths: string[]) =>
    invoke<SessionTruncateResult>("session_truncate_cmd", { envId, targetVersion, paths }),
  /** 某会话的备份列表（详情面板） */
  sessionBackups: (envId: string, path: string) =>
    invoke<SessionBackupEntry[]>("session_backups_cmd", { envId, path }),
  /** 回滚单个会话到指定备份 */
  sessionRestore: (envId: string, path: string, setDir: string, backupName: string) =>
    invoke<SessionRestoreResult>("session_restore_cmd", { envId, path, setDir, backupName }),
  sessionRollback: (envId: string) =>
    invoke<SessionRollbackResult>("session_rollback_cmd", { envId }),
  setSettings: (
    npmRegistry: string,
    dshDownloadDir: string,
    githubMirror: string,
    githubMirrors?: string[],
    launchOnBoot?: boolean,
    autoStartProfile?: boolean,
    autoStartOfficialDesktop?: boolean,
  ) =>
    invoke<void>("set_settings_cmd", {
      npmRegistry,
      dshDownloadDir,
      githubMirror,
      githubMirrors,
      launchOnBoot,
      autoStartProfile,
      autoStartOfficialDesktop,
    }),
  listDshVersions: () => invoke<DshVersionInfo[]>("list_dsh_versions_cmd"),
  installDshVersion: (version: string, targetDir: string) =>
    invoke<DshInstallResult>("install_dsh_version_cmd", { version, targetDir }),
  profileNodeModulesSize: (envId: string, profile: string, profilesDir: string) =>
    invoke<number>("profile_node_modules_size", { envId, profile, profilesDirStr: profilesDir }),
  // 整合包（DSH-PackForge）
  exportPack: (
    envId: string,
    profile: string,
    profilesDir: string,
    targetPath: string,
    packName: string,
    packVersion: string,
    displayName: string,
    dshHint?: string,
  ) => invoke<PackExportResult>("export_pack_cmd", { envId, profile, profilesDirStr: profilesDir, targetPath, packName, packVersion, displayName, dshHint }),
  marketPacks: (force = false) => invoke<PackMarketEntry[]>("market_packs_cmd", { force }),
  listPackVersions: (owner: string, repo: string) =>
    invoke<PackVersionInfo[]>("list_pack_versions_cmd", { owner, repo }),
  downloadPack: (url: string, sha256: string, size: number) =>
    invoke<string>("download_pack_cmd", { url, sha256, size }),
  importPack: (envId: string, packPath: string, profilesDir: string, dshHint?: string) =>
    invoke<PackImportResult>("import_pack_cmd", { envId, packPath, profilesDirStr: profilesDir, dshHint }),
  // 插件补全
  complementManifest: (envId: string, profile: string, profilesDir: string) =>
    invoke<ProfileManifest>("complement_manifest_cmd", { envId, profile, profilesDirStr: profilesDir }),
  complementCopy: (
    envId: string,
    srcProfile: string,
    srcProfilesDir: string,
    dstProfile: string,
    dstProfilesDir: string,
    names: string[],
  ) =>
    invoke<ComplementCopyItem[]>("complement_copy_cmd", {
      envId,
      srcProfile,
      srcProfilesDirStr: srcProfilesDir,
      dstProfile,
      dstProfilesDirStr: dstProfilesDir,
      names,
    }),
  peekPack: (packPath: string) =>
    invoke<PackPeekResult>("peek_pack_cmd", { packPath }),
  // profile 备注
  getProfileNotes: () => invoke<ProfileNotesMap>("get_profile_notes_cmd"),
  saveProfileNote: (profile: string, profilesDir: string, note: string, hintVersion: string) =>
    invoke<void>("save_profile_note_cmd", { profile, profilesDirStr: profilesDir, note, hintVersion }),
};

/** 打开保存对话框，返回用户选择的路径（取消返回 null） */
export async function pickSaveZipPath(defaultName: string): Promise<string | null> {
  const path = await saveDialog({
    title: "导出 Profile 压缩包",
    defaultPath: defaultName,
    filters: [{ name: "ZIP 压缩包", extensions: ["zip"] }],
  });
  return path ?? null;
}

/** 打开文件选择对话框选 zip */
export async function pickZipFile(): Promise<string | null> {
  const path = await openDialog({
    title: "选择 Profile 备份压缩包",
    multiple: false,
    filters: [{ name: "ZIP 压缩包", extensions: ["zip"] }],
  });
  return typeof path === "string" ? path : null;
}

/** 打开文件夹选择对话框 */
export async function pickFolder(title: string): Promise<string | null> {
  const path = await openDialog({
    title,
    directory: true,
    multiple: false,
  });
  return typeof path === "string" ? path : null;
}

/** 打开文件选择对话框选 tgz 压缩包 */
export async function pickTgzFile(): Promise<string | null> {
  const path = await openDialog({
    title: "选择插件压缩包（.tgz）",
    multiple: false,
    filters: [
      { name: "tgz 压缩包", extensions: ["tgz", "tar.gz"] },
      { name: "所有文件", extensions: ["*"] },
    ],
  });
  return typeof path === "string" ? path : null;
}

/** 打开文件选择对话框选 .dspack 整合包 */
export async function pickDspackFile(): Promise<string | null> {
  const path = await openDialog({
    title: "选择整合包（.dspack）",
    multiple: false,
    filters: [
      { name: "整合包", extensions: ["dspack"] },
      { name: "所有文件", extensions: ["*"] },
    ],
  });
  return typeof path === "string" ? path : null;
}

/** 打开保存对话框选 .dspack 整合包位置 */
export async function pickSavePackPath(defaultName: string): Promise<string | null> {
  const path = await saveDialog({
    title: "导出整合包",
    defaultPath: defaultName,
    filters: [{ name: "整合包", extensions: ["dspack"] }],
  });
  return path ?? null;
}

/** 格式化文件大小 */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
