// DSH Plugin Manager 前端类型定义

export type EnvSource = "globalCli" | "manual" | "scanDir";

export interface DshEnv {
  id: string;
  name: string;
  source: EnvSource;
  version: string;
  homeDir: string;
  runCommand: string;
  binPath: string | null;
  scanProfilesDir: string | null;
}

export interface ScanDirEntry {
  id: string;
  path: string;
  label: string;
  profilesDir: string;
}

export interface ProfileInfo {
  name: string;
  /** 所在 profiles 目录（来源），任意 dsh × 任意来源 profile 组合启动时注入 DSH_HOME */
  profilesDir: string;
  path: string;
  pluginCount: number;
  dataSize: number;
  modified: string;
  hasPatch: boolean;
  hasLock: boolean;
  hasPackage: boolean;
}

export interface PluginInfo {
  name: string;
  spec: string;
  isBundle: boolean;
  compatible: boolean | null;
  incompatibleReason: string | null;
  isDisabled: boolean;
  /** 清单中有记录，但 node_modules 中找不到实际包文件 */
  filesMissing?: boolean;
}

/** 官方自带插件视图的一条记录：组合包头（kind=bundle）或插件行（kind=row） */
export interface OfficialPluginInfo {
  /** 行 id；组合包头时为组合包全名 */
  id: string;
  /** 行声明的模块名；组合包头时为短名 */
  name: string;
  /** 所属官方组合包（全名） */
  bundle: string;
  /** 行：生效禁用状态；组合包头：是否未启用 */
  disabled: boolean;
  /** 组合包自身默认停用（用户层未覆盖时生效） */
  builtinDisabled: boolean;
  kind: "bundle" | "row";
  /** 所在组合包是否已在 profile 启用 */
  bundleEnabled: boolean;
  /** 组合包头：是否为不可停用的基础组合包 */
  locked: boolean;
  /** 组合包在 dsh.profile.bundles 中有记录，但本机找不到包文件 */
  filesMissing?: boolean;
}

// ===== M3 插件管理 =====
export interface PluginUpdate {
  name: string;
  current: string;
  latest: string;
  updatable: boolean;
  error: string | null;
}

// ===== M4 依赖健康 / 残留清理 =====
export interface DepIssue {
  name: string;
  declared: string;
  installed: boolean;
  issue: string; // "ok" | "missing"
}

export interface JunkEntry {
  name: string;
  path: string;
  size: number;
}

// ===== M5 设置 / DSH 下载 =====
export interface Settings {
  npmRegistry: string;
  dshDownloadDir: string;
  githubMirror: string;
  /** 用户自定义 GitHub 镜像列表（轮流尝试） */
  githubMirrors: string[];
  /** 开机自动启动本软件 */
  launchOnBoot: boolean;
  /** 软件启动后自动启动当前选中的 Profile（CLI/Web） */
  autoStartProfile: boolean;
  /** 软件启动后自动启动官方桌面端（DeepSeek Harness） */
  autoStartOfficialDesktop?: boolean;
  /** 手动添加的官方桌面端额外扫描目录（仅追加候选，自动检测始终保留） */
  officialDesktopDir?: string;
}

/** 已安装浏览器（「打开界面」下拉框用）；id 空串 = 系统默认浏览器 */
export interface BrowserInfo {
  id: string;
  name: string;
  exePath: string;
  /** data URL（image/png;base64,...）；失败则空串 */
  icon: string;
  isDefault: boolean;
}

export interface UpdateInfo {
  current: string;
  latest: string;
  hasUpdate: boolean;
  url: string;
  error: string;
  /** 发行说明（release 标题 + 正文，拉取失败为空） */
  notes?: string;
}

// ===== 会话版本兼容修复 =====
export interface SessionVocabInfo {
  version: string;
  count: number;
  source: string;
  /** 内置清单（非本机探测） */
  builtin: boolean;
}
export interface SessionUnknownEvent {
  kind: string;
  count: number;
  /** 受影响 seq（最多 64 个） */
  seqs: number[];
}
export interface SessionScanItem {
  path: string;
  sessionId: string;
  workspace: string;
  /** 会话标题（session/title 优先，兜底首条用户消息） */
  title: string;
  maxSeq: number;
  formatVersion: number | null;
  lines: number;
  size: number;
  modified: string;
  /** 帧解码失败/损坏（刻意不修） */
  readable: boolean;
  /** 尾部不完整帧（正在写入或上次异常退出；完整帧仍可修，修复时断尾丢弃） */
  tornTail: boolean;
  /** 90 秒内被写入过（可能正在使用；修复/截断会跳过） */
  active: boolean;
  /** 存在未知且未标 ignorable 的事件 */
  faulty: boolean;
  unknown: SessionUnknownEvent[];
}
export interface SessionScanResult {
  dir: string;
  usedVersion: string;
  usedCount: number;
  items: SessionScanItem[];
}
export interface SessionFixOutcome {
  path: string;
  /** fixed | unchanged | skipped | failed */
  status: string;
  fixedLines: number;
  /** skipped/failed 原因 */
  reason: string;
  /** 修复后重读复查通过 */
  verified: boolean;
}
export interface SessionFixResult {
  backupDir: string;
  outcomes: SessionFixOutcome[];
}
export interface SessionRollbackFailure {
  path: string;
  reason: string;
}
export interface SessionRollbackResult {
  restored: number;
  /** 回滚前对当前状态的快照目录（回滚本身可撤销）；空 = 未做快照（旧格式备份） */
  preRestoreDir: string;
  failed: SessionRollbackFailure[];
}
export interface SessionTruncateOutcome {
  path: string;
  /** truncated | skipped | failed */
  status: string;
  removedCount: number;
  removedFromSeq: number | null;
  removedTypes: string[];
  reason: string;
  verified: boolean;
}
export interface SessionTruncateResult {
  backupDir: string;
  outcomes: SessionTruncateOutcome[];
}
/** 某会话的一条备份（详情面板「备份列表」） */
export interface SessionBackupEntry {
  /** 备份集目录名（毫秒时间戳） */
  setDir: string;
  /** pre-repair | pre-truncate | pre-restore */
  trigger: string;
  createdAt: string;
  targetVersion: string;
  backupName: string;
  bytes: number;
}
export interface SessionRestoreResult {
  /** 回滚前当前状态的快照集合；空 = 未快照 */
  preRestoreDir: string;
}

export interface DshVersionInfo {
  version: string;
  tags: string[];
}

export interface DshInstallResult {
  success: boolean;
  exitCode: number | null;
  summary: string;
  binPath: string | null;
  version: string;
}

export interface RunningProcess {
  envId: string;
  /** profile 来源目录 */
  profilesDir: string;
  profile: string;
  pid: number;
  port: number;
  startedAt: string;
  /** 带 token 的 web 访问地址（点「打开界面」时使用） */
  url: string;
  /** 本次运行日志文件（保留，供「打开界面」实时提取最新 token） */
  logPath: string;
  /** 是否为「认领」实例：本软件启动后放生/遗留、重启软件后被重新接管的进程 */
  adopted?: boolean;
}

export interface DshStatus {
  running: boolean;
  process: RunningProcess | null;
  portOpen: boolean;
  /** 真正可服务：端口通 且 日志出现带 token 的 web URL（dsh web: http://...） */
  webReady?: boolean;
  /** 日志提取的带 token URL（webReady 时给出） */
  url?: string | null;
}

export interface OfficialDesktopStatus {
  running: boolean;
  pid: number | null;
  exePath: string | null;
  /** 已安装的官方桌面端版本（读取不到时为空） */
  version?: string | null;
  /** 手动添加的额外扫描目录（未设置时为 null） */
  manualDir?: string | null;
}

/** 官方桌面端可回退的历史版本 */
export interface DesktopRollbackVersion {
  version: string;
  url: string;
  size: number | null;
  /** 本机缓存或已下载的安装包中是否已有该版本 */
  cached: boolean;
}

/** 官方桌面端回退进度事件 */
export interface DesktopRollbackProgress {
  stage: string;
  message: string;
  percent?: number | null;
}

/** 孤儿 node 进程候选（同 bin.js + 同 profile 精确匹配，不在运行表；待用户确认后清理） */
export interface OrphanProcess {
  pid: number;
  port: number;
  cmdline: string;
}

export interface StartResult {
  success: boolean;
  pid: number | null;
  message: string;
  port: number;
  url: string;
}

export interface EnvPaths {
  homeDir: string;
  /** DSH_HOME：当前选中 profile 来源目录的父目录（直接包含 profiles/sessions 的数据根） */
  dshHome?: string;
  /** 当前选中 profile 的目录（不存在时为 null） */
  profileDir: string | null;
  profilesDir: string;
  /** 官方默认 DSH_HOME 下的 profiles 目录（~/.dsh/profiles）：新建 profile 未选中 profile 时的兜底默认目标目录 */
  defaultProfilesDir?: string;
  sessionsDir: string;
  logsDir: string;
  binPath: string | null;
}

export interface ExportResult {
  fileCount: number;
  zipSize: number;
  skippedSymlinks: string[];
  targetPath: string;
}

export interface ImportResult {
  profileName: string;
  finalName: string;
  renamed: boolean;
  pluginCount: number;
  targetPath: string;
}

export interface CreateProfileResult {
  name: string;
  path: string;
}

// ===== M2 在线插件安装 =====
export interface NpmSearchHit {
  name: string;
  description: string;
  version: string;
  score: number;
}

export interface NpmVersionInfo {
  version: string;
  publishedAt?: string;
  peerDependencies: Record<string, string>;
  isBundle?: boolean;
}

export interface NpmPackageInfo {
  name: string;
  description: string;
  distTags: Record<string, string>;
  versions: NpmVersionInfo[];
}

export interface PeerIssue {
  peer: string;
  requirement: string;
  runtime: string;
  satisfied: boolean;
}

export interface InstallOutcome {
  success: boolean;
  exitCode: number | null;
  summary: string;
}

export interface InstallLogLine {
  line: string;
  kind: "stdout" | "stderr";
}

export interface InstallDone {
  success: boolean;
  exitCode: number | null;
}

// ===== 插件市场目录（M2 增强） =====
export interface MarketPlugin {
  name: string;
  owner: string;
  url: string;
  category: string;
  descriptionZh: string;
  descriptionEn: string;
  npm: string | null;
  version: string | null;
  stars: number | null;
  downloads: number | null;
  install: string;
  githubOnly: boolean;
}

export interface MarketCatalog {
  name: string;
  count: number;
  updated: string;
  categories: string[];
  /** 分类显示名：key → 中文名 */
  categoryLabels?: Record<string, string>;
  plugins: MarketPlugin[];
}

// ===== 整合包（DSH-PackForge .dspack v3 / manifest v5） =====
export interface PackMarketEntry {
  name: string;
  version: string;
  displayName: string;
  description: string;
  author: string;
  category: string;
  dshVersion: string;
  profileName: string;
  downloadUrl: string;
  sha256: string;
  size: number;
  updatedAt: string;
  id: string;
  owner: string;
  repo: string;
  bundleCount: number;
  depCount: number;
  profileCount: number;
  manifestVersion: number;
  packType: string;
}

// 整合包历史版本（包仓库 GitHub Releases 懒加载）
export interface PackVersionInfo {
  tag: string;
  publishedAt: string;
  prerelease: boolean;
  size: number;
  downloadUrl: string;
  sha256: string;
  notes: string;
  dshHint: string;
}

export interface PackExportResult {
  fileCount: number;
  zipSize: number;
  sha256: string;
  targetPath: string;
}

export interface PackImportResult {
  packName: string;
  packVersion: string;
  packType: string;
  /** 落盘的 profile 名（profile 形态 1 个，dshhome 形态多个） */
  finalNames: string[];
  renamed: boolean;
  /** 写入 $DSH_HOME 的文件数 */
  homeWritten: number;
  backupDir: string;
  targetPath: string;
  /** 从包解析的依赖 DSH 版本（已写入 profile 备注「适配版本」） */
  dshHint: string;
}

export interface ProfileNote {
  note: string;
  hintVersion: string;
}

// ===== 插件补全 =====
export interface ProfileManifest {
  dependencies: Record<string, string>;
  bundles: string[];
}

export interface ComplementCopyItem {
  name: string;
  ok: boolean;
  skipped: boolean;
  reason: string;
}

export interface PackPeekUnit {
  key: string;
  bundles: string[];
  dependencies: Record<string, string>;
}

export interface PackPeekResult {
  packName: string;
  packVersion: string;
  packType: string;
  units: PackPeekUnit[];
  dshHint: string;
}

export type ProfileNotesMap = Record<string, ProfileNote>;
