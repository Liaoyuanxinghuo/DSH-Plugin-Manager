import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { api, formatSize, pickDspackFile, pickFolder, pickSavePackPath, pickSaveZipPath, pickZipFile } from "./api";
import { listen } from "@tauri-apps/api/event";
import { applyStoredOrder, migrateStoredOrder, moveItem, prependOrder, readStoredOrder } from "./reorder";
import InstallDialog from "./InstallDialog";
import ComplementDialog from "./ComplementDialog";
import { Icon } from "./icons";
import type {
  BrowserInfo,
  DshEnv,
  EnvPaths,
  DepIssue,
  JunkEntry,
  InstallDone,
  InstallLogLine,
  OrphanProcess,
  PackMarketEntry,
  PackImportResult,
  PackVersionInfo,
  PluginInfo,
  PluginUpdate,
  OfficialPluginInfo,
  ProfileInfo,
  ProfileNote,
  ProfileNotesMap,
  SessionVocabInfo,
  SessionScanResult,
  SessionScanItem,
  SessionBackupEntry,
  RunningProcess,
  Settings,
  DshVersionInfo,
  DshInstallResult,
  UpdateInfo,
  OfficialDesktopStatus,
  DesktopRollbackVersion,
  DesktopRollbackProgress,
} from "./types";
import "./App.css";

/** 列表拖拽排序：返回绑定到列表项的 props 与拖拽 class 后缀 */
const binDir = (p: string) => {
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return i > 0 ? p.slice(0, i) : p;
};

/** 首次使用引导的迷你步骤行（左栏）：done 打勾 / current 高亮 / pending 置灰 */
function OnboardMiniStep(props: {
  state: "done" | "current" | "pending";
  n: number;
  title: string;
  desc: string;
  children?: ReactNode;
}) {
  return (
    <div className={`mini-step ${props.state}`}>
      <span className="mini-badge">{props.state === "done" ? "✓" : props.n}</span>
      <div className="mini-body">
        <div className="mini-title">{props.title}</div>
        <div className="mini-desc">{props.desc}</div>
        {props.children}
      </div>
    </div>
  );
}

/**
 * 列表拖拽排序（pointer 事件实现）。
 * 说明：Tauri WebView2 对 HTML5 drag/drop 事件支持不可靠（拖拽会被系统 OLE 拦截，
 * dragstart/drop 常不触发），故改用 pointerdown/move/up 手动跟踪：
 * 按住左键移动超过 5px 进入拖拽，pointermove 按指针 Y 位置实时计算悬停项，
 * pointerup 时完成换位并持久化。
 */
function useDragReorder<T>(list: T[], onPersist: (next: T[]) => void) {
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const start = useRef<{ x: number; y: number; i: number; active: boolean }>({
    x: 0,
    y: 0,
    i: -1,
    active: false,
  });

  const bind = (i: number) => ({
    onPointerDown: (e: PointerEvent) => {
      if (e.button !== 0) return;
      start.current = { x: e.clientX, y: e.clientY, i, active: true };
    },
    onPointerMove: (e: PointerEvent) => {
      if (!start.current.active) return;
      if (dragIdx === null) {
        const dist = Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y);
        if (dist < 5) return; // 未超过阈值 → 视为普通点击，不做任何事
        setDragIdx(start.current.i);
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          /* capture 失败不阻塞拖拽 */
        }
      }
      const container = listRef.current;
      if (!container) return;
      const items = Array.from(container.querySelectorAll<HTMLElement>(".drag-item"));
      let target = items.length - 1;
      for (let k = 0; k < items.length; k++) {
        const r = items[k].getBoundingClientRect();
        if (e.clientY < r.top + r.height / 2) {
          target = k;
          break;
        }
      }
      if (target !== overIdx) setOverIdx(target);
    },
    onPointerUp: (e: PointerEvent) => {
      start.current.active = false;
      if (dragIdx !== null) {
        const target = overIdx ?? dragIdx;
        if (target !== dragIdx) {
          onPersist(moveItem(list, dragIdx, target));
        }
        setDragIdx(null);
        setOverIdx(null);
      }
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {
        /* 已释放则忽略 */
      }
    },
    onPointerCancel: () => {
      start.current.active = false;
      setDragIdx(null);
      setOverIdx(null);
    },
  });
  const dragCls = (i: number) =>
    dragIdx === i ? " drag-src" : overIdx === i && dragIdx !== null ? " drag-over" : "";
  return { bind, dragCls, listRef };
}

// 日志行样式分类：npm warn 等 → 黄色；error/ERR/ENOENT 等 → 红色；其余 stderr → 默认色
function logLineClass(l: { line: string; kind?: string }): string {
  const line = l.line.trimStart();
  if (/^(npm warn|npm WARN|warn|warning|WARN)/.test(line)) return "log-warn";
  if (
    /^(npm error|npm ERR|error|fatal|ENOENT|EACCES|EPERM|EADDRINUSE|ECONNREFUSED|ERR_|errored)/.test(line)
  ) {
    return "log-err";
  }
  return "";
}

/** 浏览器图标（data URL）；无图标时用 🌐 占位 */
function BrowserIco({ icon }: { icon: string }) {
  return icon ? (
    <img className="browser-ico" src={icon} alt="" />
  ) : (
    <span className="browser-ico browser-ico-fallback">🌐</span>
  );
}

/**
 * 「打开界面」旁的浏览器选择下拉：图标展示，默认浏览器在首位，其后是已安装浏览器。
 * 选择由调用方持久化（localStorage 全局记忆，与 DSH/Profile 无关）。
 */
function BrowserPick({
  browsers,
  value,
  onChange,
}: {
  browsers: BrowserInfo[];
  /** 选中项 id：空串 = 系统默认浏览器 */
  value: string;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);
  const cur = browsers.find((b) => b.id === value) ?? (browsers.length ? browsers[0] : null);
  return (
    <div className="browser-pick" ref={boxRef}>
      <button
        type="button"
        className="btn browser-pick-btn"
        title={cur ? `打开界面用：${cur.name}（全局记忆，点击更换）` : "选择打开界面用的浏览器（全局记忆）"}
        aria-label="选择打开界面用的浏览器"
        onClick={() => setOpen((v) => !v)}
      >
        <BrowserIco icon={cur?.icon ?? ""} />
        <span className="caret">▾</span>
      </button>
      {open && (
        <div className="browser-pick-menu" role="listbox" aria-label="已安装浏览器">
          {browsers.length === 0 ? (
            <div className="browser-pick-empty">正在检测浏览器…</div>
          ) : (
            browsers.map((b) => (
              <button
                type="button"
                key={b.id || "default"}
                className={`browser-pick-item${b.id === value ? " active" : ""}`}
                role="option"
                aria-selected={b.id === value}
                aria-label={b.name}
                title={b.name}
                onClick={() => {
                  onChange(b.id);
                  setOpen(false);
                }}
              >
                <BrowserIco icon={b.icon} />
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 官方自带插件列表：按官方组合包分组。
 * 组合包头可整包启用 / 停用（基础组合包锁定）；行可单独启停（组合包未启用时禁用）。
 */
function OfficialPluginList({
  items,
  loading,
  error,
  query,
  onQuery,
  busy,
  onToggleRow,
  onToggleBundle,
}: {
  items: OfficialPluginInfo[];
  loading: boolean;
  error: string;
  query: string;
  onQuery: (q: string) => void;
  busy: boolean;
  onToggleRow: (item: OfficialPluginInfo, enabled: boolean) => void;
  onToggleBundle: (item: OfficialPluginInfo, enabled: boolean) => void;
}) {
  if (error) {
    return <div className="empty official-error">{error}</div>;
  }
  const bundles = items.filter((i) => i.kind === "bundle");
  const rowsOf = (bundle: string) => items.filter((i) => i.kind === "row" && i.bundle === bundle);
  if (bundles.length === 0) {
    return loading ? (
      <div className="skeleton-list" aria-label="正在加载官方插件">
        <div className="skeleton-row" />
        <div className="skeleton-row" />
        <div className="skeleton-row" />
      </div>
    ) : (
      <div className="empty">该 Profile 未启用官方组合包，或当前 DSH 环境读不到组合包本体</div>
    );
  }
  const q = query.trim().toLowerCase();
  const groups = bundles
    .map((b) => {
      const rows = rowsOf(b.bundle);
      const bundleHit = q
        ? b.bundle.toLowerCase().includes(q) || b.name.toLowerCase().includes(q)
        : false;
      const matchedRows = q && !bundleHit
        ? rows.filter(
            (r) => r.id.toLowerCase().includes(q) || r.name.toLowerCase().includes(q),
          )
        : rows;
      return { bundle: b, rows: matchedRows, show: !q || bundleHit || matchedRows.length > 0 };
    })
    .filter((g) => g.show);
  return (
    <>
      <input
        className="plugin-search"
        type="search"
        placeholder="搜索官方插件（组合包 / 行 id / 模块）..."
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        disabled={busy}
      />
      {groups.length === 0 ? (
        <div className="empty">没有匹配「{query}」的官方插件</div>
      ) : (
        <div className="plugin-table official-groups">
          {groups.map(({ bundle, rows }) => (
            <div className="official-bundle" key={bundle.id}>
              <div className="official-bundle-head">
                <div className="plugin-main">
                  <div className="plugin-name">
                    {bundle.name}
                    <span className="tag official">官方</span>
                    {bundle.locked && <span className="tag note">基础</span>}
                    {!bundle.bundleEnabled && <span className="tag off">未启用</span>}
                    {bundle.filesMissing && (
                      <span
                        className="tag off"
                        title="dsh.profile.bundles 中有记录，但安装目录中找不到该组合包文件（可能已被删除）"
                      >
                        文件缺失
                      </span>
                    )}
                  </div>
                  <div className="plugin-spec">{bundle.bundle}</div>
                </div>
                <div className="plugin-actions">
                  <button
                    className={`switch ${bundle.bundleEnabled ? "on" : ""}`}
                    role="switch"
                    aria-checked={bundle.bundleEnabled}
                    aria-label={`启停官方组合包 ${bundle.name}`}
                    onClick={() => onToggleBundle(bundle, !bundle.bundleEnabled)}
                    disabled={busy || bundle.locked}
                    title={
                      bundle.locked
                        ? "基础组合包，停用会导致 profile 无法启动"
                        : bundle.filesMissing
                          ? "从 dsh.profile.bundles 移除该缺失组合包的残留条目"
                          : bundle.bundleEnabled
                            ? "停用整个组合包"
                            : "启用整个组合包"
                    }
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>
              {rows.length === 0 ? (
                <div className="official-empty-rows">
                  {bundle.filesMissing
                    ? "（组合包文件缺失，无法读取插件行；关闭右侧开关可从 dsh.profile.bundles 移除该残留条目）"
                    : "（该组合包没有可展示的插件行）"}
                </div>
              ) : (
                <div className={`official-rows ${bundle.bundleEnabled ? "" : "off"}`}>
                  {rows.map((row) => (
                    <div
                      className={`plugin-row ${row.disabled ? "disabled" : ""}`}
                      key={`${row.bundle}#${row.id}`}
                    >
                      <div className="plugin-main">
                        <div className="plugin-name">
                          {row.id}
                          {row.locked && <span className="tag hint">管理必需</span>}
                          {row.disabled && <span className="tag off">已停用</span>}
                          {!row.bundleEnabled && <span className="tag note">组合包未启用</span>}
                        </div>
                        <div className="plugin-spec">{row.name || "—"}</div>
                      </div>
                      <div className="plugin-actions">
                        <button
                          className={`switch ${row.bundleEnabled && !row.disabled ? "on" : ""}`}
                          role="switch"
                          aria-checked={row.bundleEnabled && !row.disabled}
                          onClick={() => onToggleRow(row, !(row.bundleEnabled && !row.disabled))}
                          disabled={busy || row.locked}
                          title={
                            row.locked
                              ? "插件管理器运行所必需，禁止停用"
                              : !row.bundleEnabled
                                ? "启用该插件（会先启用所属组合包）"
                                : row.disabled
                                  ? "启用该官方插件"
                                  : "停用该官方插件"
                          }
                        >
                          <span className="switch-knob" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * profile 体积缓存的键。
 * Windows 路径大小写不敏感、尾部可能带分隔符，统一规范化后再比。
 */
function profileSizeKey(name: string, profilesDir: string): string {
  return `${name.toLowerCase()}::${profilesDir.replace(/[\\/]+$/, "").toLowerCase()}`;
}

/** 桌面端哨兵环境 id（与后端 DESKTOP_ENV_ID 对齐）：desktop profile 没扫描到 dsh 本体时也能管理插件 */
const DESKTOP_ENV_ID = "__desktop__";

/** 插件管理范围记忆键：默认「已安装插件」，记住用户切换后的选择 */
const PLUGIN_SCOPE_KEY = "dshpm-plugin-scope-v2";

/** 前端伪环境：只用于把 desktop profile 的插件管理请求送进后端（后端按哨兵合成仅文件管理的环境） */
const DESKTOP_PSEUDO_ENV: DshEnv = {
  id: DESKTOP_ENV_ID,
  name: "官方桌面端",
  source: "ScanDir" as DshEnv["source"],
  version: "—",
  homeDir: "",
  runCommand: "",
  binPath: null,
  scanProfilesDir: null,
};

export default function App() {
  const [envs, setEnvs] = useState<DshEnv[]>([]);
  const [selectedEnv, setSelectedEnv] = useState<string>(() => localStorage.getItem("dshpm-sel-env") ?? "");
  const [profiles, setProfiles] = useState<ProfileInfo[]>([]);
  // profile 体积缓存：后端在独立线程里算体积、逐条 emit `profile-size`，
  // 而列表重建（扫描结束 / 初始化后刷新）会拿到 `dataSize: 0` 的新对象。
  // 这张表兜住已算好的体积，任何一次 setProfiles 都按表回填，不会被打回「—」。
  const profileSizesRef = useRef<Map<string, number>>(new Map());
  /** 把已知体积贴回列表（无记录的保持原样） */
  const applyKnownSizes = useCallback(
    (list: ProfileInfo[]) =>
      list.map((p) => {
        const s = profileSizesRef.current.get(profileSizeKey(p.name, p.profilesDir));
        return s === undefined || s === p.dataSize ? p : { ...p, dataSize: s };
      }),
    [],
  );
  const [selectedProfile, setSelectedProfile] = useState<string>(() => localStorage.getItem("dshpm-sel-profile") ?? "");
  // 来源目录一并记住：启动后立即显示「来源」并可直接启动，不必等扫描
  const [selectedProfilesDir, setSelectedProfilesDir] = useState<string>(
    () => localStorage.getItem("dshpm-sel-profile-dir") ?? "",
  );
  // 增量扫描/重排时锚定选中项，防止异步 setState 竞态把选中踢掉
  const selectedProfileRef = useRef(selectedProfile);
  const selectedDirRef = useRef(selectedProfilesDir);
  const selectedEnvRef = useRef(selectedEnv);
  const startingRef = useRef(false); // 启动防抖：连点「启动」不重复拉起（后端另有 per-key 互斥）
  useEffect(() => {
    selectedProfileRef.current = selectedProfile;
    selectedDirRef.current = selectedProfilesDir;
  }, [selectedProfile, selectedProfilesDir]);
  useEffect(() => {
    selectedEnvRef.current = selectedEnv;
  }, [selectedEnv]);
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [pluginsLoading, setPluginsLoading] = useState(false);
  const [pluginQuery, setPluginQuery] = useState("");
  // 插件管理范围：已安装（第三方）↔ 官方自带（官方组合包的行）
  // 默认显示「已安装插件」并记住上次选择；v2 新键忽略历史版本存下的旧值，升级后首次也回到默认
  const [pluginScope, setPluginScope] = useState<"third" | "official">(() => {
    const saved = localStorage.getItem(PLUGIN_SCOPE_KEY);
    return saved === "official" || saved === "third" ? saved : "third";
  });
  useEffect(() => {
    localStorage.setItem(PLUGIN_SCOPE_KEY, pluginScope);
  }, [pluginScope]);
  const [officialPlugins, setOfficialPlugins] = useState<OfficialPluginInfo[]>([]);
  const [officialLoading, setOfficialLoading] = useState(false);
  const [officialError, setOfficialError] = useState("");
  const [confirmOfficialOff, setConfirmOfficialOff] = useState<OfficialPluginInfo | null>(null);
  const [confirmOfficialNeedBundle, setConfirmOfficialNeedBundle] =
    useState<OfficialPluginInfo | null>(null);
  const [confirmOfficialBundleOff, setConfirmOfficialBundleOff] =
    useState<OfficialPluginInfo | null>(null);
  // 多实例：全部运行中的 DSH 进程（跨环境跨 profile）
  const [runnings, setRunnings] = useState<RunningProcess[]>([]);
  const [paths, setPaths] = useState<EnvPaths | null>(null);
  const [port, setPort] = useState(() => Number(localStorage.getItem("dshpm-sel-port")) || 3080);
  // 自动分配端口（默认开启，保证多实例不冲突）
  const [autoPort, setAutoPort] = useState(() => localStorage.getItem("dshpm-auto-port") !== "0");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>("");
  const [info, setInfo] = useState<string>("");
  // Toast 轻提示（顶部居中、自动消失）：插件启停这类轻量操作反馈；错误仍走顶部 banner
  const [toasts, setToasts] = useState<{ id: number; text: string; kind: "info" | "success" | "error" }[]>([]);
  const toastSeq = useRef(0);
  const pushToast = useCallback((text: string, kind: "info" | "success" | "error" = "success") => {
    const id = ++toastSeq.current;
    setToasts((prev) => [...prev.slice(-3), { id, text, kind }]); // 最多同时 4 条
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3000);
  }, []);
  // 导出/导入状态
  const [exportTarget, setExportTarget] = useState<{ profile: string; profilesDir: string; nmSize: number | null } | null>(null);
  // 长任务（导出 zip / 打包整合包 / 克隆 profile）状态：只驱动进度提示，
  // **不占用**全局 busy —— 长任务期间界面其余部分照常可用。
  const [exporting, setExporting] = useState<null | "zip" | "pack" | "clone">(null);
  const [exportElapsed, setExportElapsed] = useState(0);
  // 整合包导入对话框
  // 长任务计时（用于「已运行 Ns」提示，让用户知道还在动）
  useEffect(() => {
    if (exporting === null) {
      setExportElapsed(0);
      return;
    }
    const t = setInterval(() => setExportElapsed((e) => e + 1), 1000);
    return () => clearInterval(t);
  }, [exporting]);
  const [showImportDialog, setShowImportDialog] = useState(false);
  // profile 备注
  const [notes, setNotes] = useState<ProfileNotesMap>({});
  const [noteTarget, setNoteTarget] = useState<{ profile: string; profilesDir: string } | null>(null);
  // 会话版本兼容修复（右键 profile → 会话修复）
  const [sessionFixTarget, setSessionFixTarget] = useState<{ profile: string; profilesDir: string } | null>(null);
  const [showInitHint, setShowInitHint] = useState(false);
  const [showInitBtn, setShowInitBtn] = useState(false);
  /** 流式渲染：扫到一个显示一个；此项仅表示「扫描是否结束」（空态文案用） */
  const [profilesReady, setProfilesReady] = useState(false);
  /** 环境列表流式扫描结束标记（对齐 profilesReady：骨架屏 → 空态） */
  const [envsReady, setEnvsReady] = useState(false);
  const [initRunning, setInitRunning] = useState(false);
  // 「打开界面」浏览器选择：全局记忆（localStorage，与 DSH/Profile 无关）；空串 = 系统默认
  const [browsers, setBrowsers] = useState<BrowserInfo[]>([]);
  const [browserExe, setBrowserExe] = useState<string>(() => localStorage.getItem("dshpm-browser") ?? "");
  // 界面外观主题：全局记忆（localStorage），默认暗夜（dark）
  const [theme, setTheme] = useState<string>(() => localStorage.getItem("dshpm-theme") || "dark");
  // 在线安装对话框
  const [showInstall, setShowInstall] = useState(false);
  const [installTab, setInstallTab] = useState<"market" | "search" | "custom" | "local">("market");
  // 启动自动检查软件自身更新（后台静默，失败不打扰；有更新才弹模态，本次运行最多弹一次）
  const [startupUpdate, setStartupUpdate] = useState<UpdateInfo | null>(null);
  useEffect(() => {
    const t = setTimeout(() => {
      api
        .checkUpdate()
        .then((info) => {
          if (info?.hasUpdate && !info.error) setStartupUpdate(info);
        })
        .catch(() => {});
    }, 3000);
    return () => clearTimeout(t);
  }, []);
  // 插件补全对话框
  const [showComplement, setShowComplement] = useState(false);
  // M3 插件管理
  const [updates, setUpdates] = useState<PluginUpdate[] | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingName, setUpdatingName] = useState<string | null>(null);
  const [confirmUninstall, setConfirmUninstall] = useState<PluginInfo | null>(null);
  const [refreshingPlugins, setRefreshingPlugins] = useState(false);
  // 新建 / 删除 profile
  const [showCreateProfile, setShowCreateProfile] = useState(false);
  const [confirmDeleteProfile, setConfirmDeleteProfile] = useState<ProfileInfo | null>(null);
  // 重命名 profile（右键菜单 / 行内 ✏ 按钮打开）
  const [renameTarget, setRenameTarget] = useState<{ name: string; profilesDir: string } | null>(null);
  // 右键行菜单（重命名 / 备注）
  const [rowMenu, setRowMenu] = useState<{ name: string; profilesDir: string } | null>(null);
  // 官方桌面版（DeepSeek Harness.exe）运行状态探测
  const [officialDesktopStatus, setOfficialDesktopStatus] = useState<OfficialDesktopStatus | null>(null);
  // 官方桌面端版本回退弹窗与进度
  const [showRollback, setShowRollback] = useState(false);
  const [rollbackVersions, setRollbackVersions] = useState<DesktopRollbackVersion[]>([]);
  const [rollbackLoading, setRollbackLoading] = useState(false);
  const [rollbackError, setRollbackError] = useState("");
  const [rollbackTarget, setRollbackTarget] = useState<string | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [rollbackProgress, setRollbackProgress] = useState<DesktopRollbackProgress | null>(null);
  // 左上角工作区切换：cli = 环境 × Profile 三栏；desktop = 只管理官方桌面端 desktop Profile（无中栏）
  const [workspaceMode, setWorkspaceMode] = useState<"cli" | "desktop">(() => {
    const saved = localStorage.getItem("dshpm-workspace-mode");
    return saved === "cli" || saved === "desktop" ? saved : "desktop"; // 默认桌面端，记住上次选择
  });
  const isDesktopProfile = workspaceMode === "desktop";
  // 记住 desktop Profile 的来源目录（扫描没出结果时也能直接发请求，后端按默认 DSH_HOME 兜底）
  const [desktopDir, setDesktopDir] = useState<string>(() => localStorage.getItem("dshpm-desktop-dir") ?? "");
  useEffect(() => {
    localStorage.setItem("dshpm-workspace-mode", workspaceMode);
  }, [workspaceMode]);
  useEffect(() => {
    if (desktopDir) localStorage.setItem("dshpm-desktop-dir", desktopDir);
  }, [desktopDir]);
  // 启动前发现孤儿 node（同 bin.js × 同 profile，不在运行表）→ 严格匹配 + 手动确认
  const [orphanPrompt, setOrphanPrompt] = useState<{
    envId: string;
    profile: string;
    pdir: string;
    list: OrphanProcess[];
  } | null>(null);
  const [creatingProfile, setCreatingProfile] = useState(false);
  const [deletingProfile, setDeletingProfile] = useState(false);
  // M4 依赖健康 / 残留清理
  const [deps, setDeps] = useState<DepIssue[] | null>(null);
  const [checkingDeps, setCheckingDeps] = useState(false);
  const [fixingDeps, setFixingDeps] = useState(false);
  const [junk, setJunk] = useState<JunkEntry[] | null>(null);
  const [scanningJunk, setScanningJunk] = useState(false);
  const [cleaningJunk, setCleaningJunk] = useState(false);
  const [confirmCleanJunk, setConfirmCleanJunk] = useState(false);
  // 卡片折叠：文件系统默认折叠、健康维护默认展开；记住用户选择（localStorage）
  const [foldFs, setFoldFs] = useState<boolean>(() => localStorage.getItem("dshpm-fold-fs") !== "expanded");
  const [foldHealth, setFoldHealth] = useState<boolean>(() => localStorage.getItem("dshpm-fold-health") === "collapsed");
  const toggleFoldFs = () => {
    setFoldFs((v) => {
      const nv = !v;
      localStorage.setItem("dshpm-fold-fs", nv ? "collapsed" : "expanded");
      return nv;
    });
  };
  const toggleFoldHealth = () => {
    setFoldHealth((v) => {
      const nv = !v;
      localStorage.setItem("dshpm-fold-health", nv ? "collapsed" : "expanded");
      return nv;
    });
  };
  // 关闭软件时仍有 DSH 在运行 → 三选一弹窗（关闭所有 / 放生 / 取消）
  const [closeCheck, setCloseCheck] = useState<number | null>(null);
  const [closingAll, setClosingAll] = useState(false);
  // 移除 DSH 环境二次确认（手动 = 磁盘删除版本目录；扫描目录 = 仅移出列表）
  const [confirmRemoveEnv, setConfirmRemoveEnv] = useState<{ env: DshEnv; isManual: boolean } | null>(null);
  // M5 设置 / DSH 下载
  const [showSettings, setShowSettings] = useState(false);
  const [showDshDownload, setShowDshDownload] = useState(false);
  // 便携运行时（%AppData%\dsh-plugin-manager\runtime）是否就绪；未就绪时「下载DSH」变红色「初始化环境」
  const [portableReady, setPortableReady] = useState<boolean | null>(null);
  // Git 来源："system" / "portable" / "none"（none = 需初始化便携 Git）
  const [gitStatus, setGitStatus] = useState<string | null>(null);
  const [initingPortable, setInitingPortable] = useState(false);
  const [portableBannerOpen, setPortableBannerOpen] = useState(true);
  const [portableLogs, setPortableLogs] = useState<string[]>([]);
  const gitMissing = gitStatus === "missing" || gitStatus === "none";
  const needInit = portableReady === false || gitMissing;
  // 运行环境真正就绪：portableReady 需明确为 true 且 Git 不缺（检测中 null 按未就绪展示）
  const runtimeReady = portableReady === true && !gitMissing;
  // 「可用」Profile：排除官方桌面端专属的 desktop（归官方客户端使用，不代表本工具的 Profile 已准备）
  const usableProfileCount = profiles.filter((p) => p.name.toLowerCase() !== "desktop").length;

  // 检测便携运行时 + Git 来源（要求.md 二.6：与 Node 便携运行时一并检测）
  useEffect(() => {
    api
      .checkPortableRuntime()
      .then((ok) => setPortableReady(!!ok))
      .catch(() => setPortableReady(false));
    api
      .checkPortableGit()
      .then((s) => setGitStatus(s || "none"))
      .catch(() => setGitStatus("none"));
  }, []);

  // 「便携环境就绪」横幅 2s 后自动关闭（Node 与 Git 都就绪才提示）
  useEffect(() => {
    if (portableReady === true && !gitMissing && portableBannerOpen) {
      const t = setTimeout(() => setPortableBannerOpen(false), 2000);
      return () => clearTimeout(t);
    }
  }, [portableReady, gitMissing, portableBannerOpen]);

  // 加载 profile 备注（仅提示，无任何约束）；导入整合包写入了「适配版本」后需手动刷新
  const loadNotes = useCallback(async () => {
    await api
      .getProfileNotes()
      .then((m) => setNotes(m ?? {}))
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadNotes();
  }, [loadNotes]);

  // 记住上次选择（环境 / profile / 端口）
  useEffect(() => {
    if (selectedEnv) localStorage.setItem("dshpm-sel-env", selectedEnv);
  }, [selectedEnv]);
  useEffect(() => {
    if (selectedProfile) localStorage.setItem("dshpm-sel-profile", selectedProfile);
  }, [selectedProfile]);
  useEffect(() => {
    if (selectedProfilesDir) localStorage.setItem("dshpm-sel-profile-dir", selectedProfilesDir);
  }, [selectedProfilesDir]);
  useEffect(() => {
    localStorage.setItem("dshpm-sel-port", String(port));
  }, [port]);
  useEffect(() => {
    localStorage.setItem("dshpm-auto-port", autoPort ? "1" : "0");
  }, [autoPort]);
  // 浏览器选择全局记忆（与 DSH/Profile 无关）
  useEffect(() => {
    localStorage.setItem("dshpm-browser", browserExe);
  }, [browserExe]);
  // 界面外观主题同步到 html 根节点与 localStorage
  useEffect(() => {
    localStorage.setItem("dshpm-theme", theme);
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);
  // 启动时探测已安装浏览器；记住的浏览器已卸载则回退默认（空串）
  useEffect(() => {
    let alive = true;
    api
      .listBrowsers()
      .then((list) => {
        if (!alive) return;
        setBrowsers(list);
        setBrowserExe((cur) => (cur && !list.some((b) => b.id === cur) ? "" : cur));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // F12 / Ctrl+Shift+I 切换 DevTools。WebView2 的浏览器快捷键在 DevTools 关闭时
  // 会吞掉 F12 且不转发给页面，故显式监听并调 toggle_devtools 兜底（release 也可用）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const isF12 = e.key === "F12";
      const isInspect =
        e.ctrlKey && e.shiftKey && !e.altKey && (e.key === "I" || e.key === "i");
      if (!isF12 && !isInspect) return;
      e.preventDefault();
      void api.toggleDevtools().catch(() => {});
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 加载环境列表（对齐中栏 profile 流式：手动环境立即上屏，全局 CLI 探测完补上；
  // 扫完按用户拖拽顺序定稿；选中项按 id 锚定，扫描/重排都不会被踢掉）
  const loadEnvs = useCallback(async () => {
    setEnvsReady(false);
    try {
      const seen = new Map<string, DshEnv>();
      const sortAll = (list: DshEnv[]) =>
        applyStoredOrder(list, (e) => e.id, readStoredOrder("dshpm-env-order"));
      const pushOne = (e: DshEnv) => {
        if (!e) return;
        seen.set(e.id, e);
        setEnvs(sortAll([...seen.values()]));
      };
      const un = await listen<DshEnv>("env-found", (ev) => {
        if (ev.payload) pushOne(ev.payload);
      }).catch(() => undefined);
      try {
        await api.scanEnvsLive();
      } catch {
        /* 流式接口失败则走全量兜底 */
      }
      un?.();
      if (seen.size === 0) {
        const all = (await api.scanEnvs().catch(() => [])) ?? [];
        for (const e of all) pushOne(e);
      }
      const finalList = sortAll([...seen.values()]);
      setEnvs(finalList);
      setEnvsReady(true);
      // 选中锚定：有则保住，已消失才回退到第一个
      const prev = selectedEnvRef.current;
      if (prev) {
        const hit = finalList.find((e) => e.id === prev);
        if (hit) setSelectedEnv(hit.id);
        else if (finalList.length > 0) setSelectedEnv(finalList[0].id);
        else setSelectedEnv("");
      } else if (finalList.length > 0) {
        setSelectedEnv(finalList[0].id);
      } else {
        setSelectedEnv("");
      }
    } catch (e) {
      setEnvsReady(true);
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    loadEnvs();
  }, [loadEnvs]);

  // 加载 profile：
  // - 扫到一个就写入 profiles 并立刻可渲染（流式），同时可见（供初始化计时判断）
  // - profilesReady 仅标记扫描结束（空态文案）；选中项按 name+目录锚定，扫描/重排都不会被踢掉
  const loadProfiles = useCallback(async () => {
    // 不占用 busy：扫描后台进行，启动/停止等操作不被「正在扫描」挡住
    setProfilesReady(false);
    try {
      const seen = new Map<string, ProfileInfo>();
      const keyOf = (x: { name: string; profilesDir: string }) => `${x.name}::${x.profilesDir}`;
      const sortAll = (list: ProfileInfo[]) => {
        const stored = migrateStoredOrder(
          readStoredOrder("dshpm-prof-order"),
          list,
          keyOf,
          (x) => x.name,
        );
        return applyStoredOrder(list, keyOf, stored);
      };
      // 扫到一个 → 进列表数据（不在 UI 展现，但 profiles.length 已 >0）
      // 贴一次体积账：重新扫描时命中缓存，列表不会先从「—」闪一下再填
      const pushOne = (p: ProfileInfo) => {
        if (!p) return;
        seen.set(keyOf(p), p);
        setProfiles(sortAll(applyKnownSizes([...seen.values()])));
      };

      const un = await listen<ProfileInfo>("profile-found", (e) => {
        if (e.payload) pushOne(e.payload);
      }).catch(() => undefined);

      const dirs = (await api.listScanDirs().catch(() => [])) ?? [];
      try {
        await api.scanProfilesLive(["", ...dirs.map((d) => d.profilesDir)]);
      } catch {
        /* 流式接口失败则走全量兜底 */
      }
      un?.();
      if (seen.size === 0) {
        const all = (await api.listAllProfiles().catch(() => [])) ?? [];
        for (const p of all) pushOne(p);
      }
      // 扫描结束：按拖拽顺序一次性显示（体积按账回填，避免被 dataSize:0 覆盖）
      const finalList = sortAll(applyKnownSizes([...seen.values()]));
      setProfiles(finalList);
      setProfilesReady(true);

      // 选中锚定：有则保住（name+目录优先），已消失才回退到第一个
      // desktop 归「官方桌面端」工作区，不参与 CLI/Web 中栏的 Profile 选择
      const selectable = finalList.filter((p) => p.name.toLowerCase() !== "desktop");
      const prevName = selectedProfileRef.current;
      const prevDir = selectedDirRef.current;
      if (prevName && prevName.toLowerCase() !== "desktop") {
        const hit =
          selectable.find((p) => p.name === prevName && p.profilesDir === prevDir) ??
          selectable.find((p) => p.name === prevName);
        if (hit) {
          setSelectedProfile(hit.name);
          setSelectedProfilesDir(hit.profilesDir);
        } else if (selectable.length > 0) {
          setSelectedProfile(selectable[0].name);
          setSelectedProfilesDir(selectable[0].profilesDir);
        } else {
          setSelectedProfile("");
          setSelectedProfilesDir("");
        }
      } else if (selectable.length > 0) {
        setSelectedProfile(selectable[0].name);
        setSelectedProfilesDir(selectable[0].profilesDir);
      }
    } catch (e) {
      setError(String(e));
    }
  }, [applyKnownSizes]);

  useEffect(() => {
    loadProfiles();
  }, [loadProfiles]);

  // 选中 profile 变化 → 同步其来源目录（同名多来源时保留已选目录，不回退到第一项）
  useEffect(() => {
    setSelectedProfilesDir((cur) => {
      const exact = profiles.find((x) => x.name === selectedProfile && x.profilesDir === cur);
      if (exact) return cur;
      return profiles.find((x) => x.name === selectedProfile)?.profilesDir ?? cur ?? "";
    });
  }, [selectedProfile, profiles]);

  /** 按 profile 名（可带目录提示）取来源目录，避免同名多来源时指到第一项 */
  const profileDirOf = useCallback(
    (name: string, dirHint?: string): string => {
      const isDesk = name.toLowerCase() === "desktop";
      const hint = dirHint ?? (isDesk ? desktopDir : selectedProfilesDir);
      const exact = profiles.find((x) => x.name === name && x.profilesDir === hint);
      if (exact) return exact.profilesDir;
      return profiles.find((x) => x.name === name)?.profilesDir ?? hint;
    },
    [profiles, selectedProfilesDir, desktopDir],
  );

  // 官方桌面端工作区的固定目标：desktop Profile（不依赖左栏环境，也不参与中栏选择）
  const desktopProfile = profiles.find((p) => p.name.toLowerCase() === "desktop") ?? null;
  const desktopProfileDir = desktopProfile?.profilesDir || desktopDir;
  useEffect(() => {
    if (desktopProfile && desktopProfile.profilesDir !== desktopDir) {
      setDesktopDir(desktopProfile.profilesDir);
    }
  }, [desktopProfile, desktopDir]);

  // 当前工作区实际操作的 env / profile / 目录：CLI 模式用选中项，桌面模式固定哨兵 + desktop
  const activeProfile = isDesktopProfile ? "desktop" : selectedProfile;
  const activeProfileDir = isDesktopProfile ? desktopProfileDir : selectedProfilesDir;
  const envArg = isDesktopProfile ? DESKTOP_ENV_ID : selectedEnv;
  const canOperateProfile = isDesktopProfile || (!!selectedProfile && !!selectedEnv);
  // 桌面工作区：已探测完成但没找到官方桌面端程序（未安装 / 非默认安装路径）
  const desktopMissing =
    isDesktopProfile &&
    !!officialDesktopStatus &&
    !officialDesktopStatus.running &&
    !officialDesktopStatus.exePath;
  const DESKTOP_DOWNLOAD_URL = "https://www.deepseek.com/harness/";

  // profiles 的最新值引用：体积回填/流式扫描会频繁重建数组，
  // 下方 effect 只依赖「选中项是否已进列表」的布尔量，避免每次回填都重拉插件列表
  const profilesRef = useRef<ProfileInfo[]>(profiles);
  useEffect(() => {
    profilesRef.current = profiles;
  }, [profiles]);
  const selectedInList =
    !!selectedProfile &&
    profiles.some(
      (x) =>
        x.name === selectedProfile && (!selectedProfilesDir || x.profilesDir === selectedProfilesDir),
    );

  // 加载插件列表（来源目录直接按当前 profile 推导，避免选中瞬间 state 未同步的竞态）
  useEffect(() => {
    if (!canOperateProfile) {
      setPlugins([]);
      setPluginsLoading(false);
      setUpdates(null);
      return;
    }
    let pdir: string;
    if (isDesktopProfile) {
      // 桌面模式不看 profiles 列表（desktop 没扫到也能管理，目录空则由后端按默认 DSH_HOME 兜底）
      pdir = activeProfileDir;
    } else {
      const list = profilesRef.current;
      const p =
        list.find((x) => x.name === selectedProfile && x.profilesDir === selectedProfilesDir) ??
        list.find((x) => x.name === selectedProfile);
      if (!p) {
        // 记住的 profile 不在当前合并列表中（来源目录未扫到）：静默跳过，不报错
        setPlugins([]);
        setPluginsLoading(false);
        setUpdates(null);
        return;
      }
      pdir = p.profilesDir;
    }
    let alive = true; // 竞态守卫：快速切换 profile 时丢弃旧响应
    setPluginsLoading(true);
    api
      .listPlugins(envArg, activeProfile, pdir)
      .then((r) => {
        if (alive) setPlugins(r);
      })
      .catch((e) => {
        if (alive) setError(String(e));
      })
      .finally(() => {
        if (alive) setPluginsLoading(false);
      });
    setUpdates(null);
    return () => {
      alive = false;
    };
  }, [canOperateProfile, envArg, activeProfile, activeProfileDir, selectedProfilesDir, selectedInList, isDesktopProfile]);

  // 加载官方自带插件（始终拉取：Tab 上的数量即使停留在「已安装插件」也要正确显示）
  useEffect(() => {
    if (!canOperateProfile) {
      setOfficialPlugins([]);
      setOfficialError("");
      setOfficialLoading(false);
      return;
    }
    let pdir: string;
    if (isDesktopProfile) {
      pdir = activeProfileDir;
    } else {
      const list = profilesRef.current;
      const p =
        list.find((x) => x.name === selectedProfile && x.profilesDir === selectedProfilesDir) ??
        list.find((x) => x.name === selectedProfile);
      if (!p) {
        setOfficialPlugins([]);
        setOfficialError("");
        return;
      }
      pdir = p.profilesDir;
    }
    let alive = true;
    setOfficialLoading(true);
    setOfficialError("");
    api
      .listOfficialPlugins(envArg, activeProfile, pdir)
      .then((r) => {
        if (alive) setOfficialPlugins(r);
      })
      .catch((e) => {
        if (alive) {
          setOfficialPlugins([]);
          setOfficialError(String(e));
        }
      })
      .finally(() => {
        if (alive) setOfficialLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [canOperateProfile, envArg, activeProfile, activeProfileDir, selectedProfilesDir, selectedInList, isDesktopProfile]);

  // 加载路径（随环境 × profile 变化：文件入口对准当前选中的 profile 目录）
  useEffect(() => {
    if (!envArg) return;
    const pdir = isDesktopProfile
      ? activeProfileDir
      : profilesRef.current.find(
          (x) => x.name === selectedProfile && x.profilesDir === selectedProfilesDir,
        )?.profilesDir ?? selectedProfilesDir;
    api
      .getEnvPaths(envArg, activeProfile, pdir)
      .then(setPaths)
      .catch(() => {});
  }, [envArg, activeProfile, activeProfileDir, selectedProfilesDir, selectedInList, isDesktopProfile]);

  // profile 体积异步回填：后端在列表出完之后才在后台线程统计（一个带 node_modules 的
  // profile 有数万文件，实测 16~21 秒），算好一条补一条 —— 列表本身不再被体积拖住。
  // 注意：事件可能早于/晚于 `setProfiles` 落地，所以先记账再改列表，
  // 列表重建时由 applyKnownSizes 按账回填（否则会被 dataSize:0 的新对象覆盖成「—」）。
  useEffect(() => {
    let un: (() => void) | undefined;
    let active = true;
    listen<{ name: string; profilesDir: string; dataSize: number }>("profile-size", (e) => {
      const p = e.payload;
      if (!active || !p) return;
      profileSizesRef.current.set(profileSizeKey(p.name, p.profilesDir), p.dataSize);
      setProfiles((prev) =>
        prev.map((x) =>
          x.name === p.name && x.profilesDir === p.profilesDir ? { ...x, dataSize: p.dataSize } : x,
        ),
      );
    })
      .then((f) => {
        if (active) un = f;
        else f();
      })
      .catch(() => {});
    return () => {
      active = false;
      un?.();
    };
  }, []);

  useEffect(() => {
    const tick = async () => {
      // 窗口不可见（最小化 / 切到别的窗口）时跳过：后台轮询没意义，白烧 IPC 与磁盘
      // 窗口不可见（最小化 / 切到别的窗口）时跳过：后台轮询没意义，白烧 IPC 与磁盘。
      // 用 visibilityState 而不是 document.hidden：后者在非可视宿主（jsdom "prerender"）
      // 里恒为 true，会把轮询整个掐掉。
      if (document.visibilityState === "hidden") return;
      const l = await api.listRunning().catch(() => null);
      // 拉取失败（null）时保持原状态：清空会让按钮瞬间从「停止」跳回「启动」
      if (l) setRunnings(l);
      // 并行探测（旧实现 for + await 串行：N 个实例 = N 次串行往返）
      const probed = await Promise.all(
        (l ?? []).map(async (r) => ({
          r,
          st: await api.dshStatus(r.envId, r.profile, r.profilesDir).catch(() => null),
        })),
      );
      const hit = probed.find((x) => x.st?.webReady);
      if (!hit) return;
      const u = hit.st?.url || `http://127.0.0.1:${hit.r.port}/`;
      const label = u.includes("token=") ? u : `${u}（点「打开界面」自动登录）`;
      setInfo((prev) => {
        // 可设置：空 / 等待中 / 或「自动登录」版升级为 token 地址版
        const replaceable =
          prev === "" ||
          prev.includes("正在等待服务就绪") ||
          prev.includes("启动中") ||
          (prev.includes("自动登录") && u.includes("token="));
        return replaceable ? `服务已就绪：${label}` : prev;
      });
    };
    tick();
    const t = setInterval(tick, 3000);
    const onVisible = () => {
      if (document.visibilityState !== "hidden") void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  useEffect(() => {
    if (!isDesktopProfile) return;
    let active = true;
    const pollDesktop = async () => {
      if (document.visibilityState === "hidden") return; // 窗口不可见时不轮询
      const st = await api.getOfficialDesktopStatus().catch(() => null);
      if (active && st) {
        setOfficialDesktopStatus(st);
      }
    };
    pollDesktop();
    const t = setInterval(pollDesktop, 3000);
    return () => {
      active = false;
      clearInterval(t);
    };
  }, [isDesktopProfile]);

  // 官方桌面端版本回退进度事件
  useEffect(() => {
    const un = listen<DesktopRollbackProgress>("desktop-rollback-progress", (e) => {
      setRollbackProgress(e.payload);
    });
    return () => {
      un.then((f) => f()).catch(() => {});
    };
  }, []);

  // 关闭软件拦截：若有 DSH 在运行 → 阻止关闭并弹窗三选一
  useEffect(() => {
    let unsub: (() => void) | undefined;
    import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        const w = getCurrentWindow();
        unsub = await w.onCloseRequested(async (event) => {
          // 先同步阻止关闭（否则 await 期间窗口会直接关掉），再异步查询
          event.preventDefault();
          try {
            const runs = await api.listRunning();
            if (runs && runs.length > 0) {
              setCloseCheck(runs.length);
            } else {
              // 无运行实例 → 正常关闭（destroy 不触发本回调，不会死循环）
              await w.destroy();
            }
          } catch {
            await w.destroy();
          }
        });
      })
      .catch(() => {});
    return () => unsub?.();
  }, []);

  // 关闭选择：stop-all（停全部后退出）/ release（放生，DSH 继续后台运行）/ cancel
  const closeAppChoice = async (action: "stop-all" | "release" | "cancel") => {
    if (action === "cancel") {
      setCloseCheck(null);
      return;
    }
    try {
      if (action === "stop-all") {
        setClosingAll(true);
        const failed = await api.stopAllDsh();
        if (failed && failed.length > 0) {
          setInfo(`以下 DSH 停止失败（软件仍将退出）：${failed.join("；")}`);
        }
      }
      const w = (await import("@tauri-apps/api/window")).getCurrentWindow();
      await w.destroy();
    } catch (e) {
      setCloseCheck(null);
      setError(`关闭失败：${e}`);
    } finally {
      setClosingAll(false);
    }
  };

  // 启动 + 就绪轮询（供启动/重启共用）
  // 就绪 = web 可访问（webReady）。token 行被插件拖住也没关系——
  // 点「打开界面」会自动登录（token 地址或免 token 铸 cookie），不干等 token。
  const startAndPoll = async (eid: string, pname: string, pdir: string) => {
    const r = await api.startDsh(eid, pname, pdir, autoPort ? undefined : port);
    setInfo(`${r.message} — 正在等待服务就绪...`);
    api.listRunning().then((l) => setRunnings(l ?? [])).catch(() => {});
    const softAt = Date.now() + 120000;
    const hardStop = Date.now() + 600000;
    let softShown = false;
    const poll = setInterval(async () => {
      const st = await api.dshStatus(eid, pname, pdir).catch(() => null);
      if (st && !st.running) {
        // 进程已退出（后端自动清理了死进程）
        clearInterval(poll);
        api.listRunning().then((l) => setRunnings(l ?? [])).catch(() => {});
        setInfo("启动失败：进程已退出（可能是 DSH 版本与 profile 不匹配），请选择匹配的 DSH 版本");
        return;
      }
      // webReady = 可访问 → 就绪可打开（token 或自动登录均可）
      if (st?.webReady) {
        clearInterval(poll);
        api.listRunning().then((l) => setRunnings(l ?? [])).catch(() => {});
        const u = st?.url || r.url;
        const label = u && u.includes("token=") ? u : `${u || ""}（点「打开界面」自动登录）`;
        setInfo(`服务已就绪：${label}`);
        return;
      }
      if (Date.now() > hardStop) {
        clearInterval(poll);
        api.listRunning().then((l) => setRunnings(l ?? [])).catch(() => {});
        setInfo("启动超时：web 一直未响应，请查看日志（常见于 MCP 初始化失败/网络超时）");
        return;
      }
      // 软时限到达仍未就绪：提示一次后继续等（极慢 profile 的 MCP 可能拖更久）
      if (!softShown && Date.now() > softAt) {
        softShown = true;
        setInfo(
          st?.portOpen
            ? "web 端口已通但服务尚未响应，继续等待…"
            : "启动较慢，仍在等待服务就绪…",
        );
      }
    }, 1000);
  };

  const handleStart = async (envIdArg?: string, profileArg?: string, pdirHint?: string) => {
    if (startingRef.current) return; // 防抖：启动进行中忽略重复点击（后端另有 per-key 互斥）
    startingRef.current = true;
    const eid = envIdArg ?? selectedEnv;
    const pname = profileArg ?? selectedProfile;
    if (!eid || !pname) {
      setError("请先选择环境和 Profile");
      startingRef.current = false;
      return;
    }
    setBusy(true);
    setError("");
    setInfo("");
    // 行内启动自带该列表项自己的来源目录（同名多来源 profile 精确到此目录）；
    // 扫描未完成时列表可能为空 → 回退到记住的来源目录（localStorage），不挡启动
    const pdir =
      pdirHint ??
      profiles.find((x) => x.name === pname)?.profilesDir ??
      (pname === selectedProfile ? selectedProfilesDir : "");
    if (!pdir) {
      setError(`未找到 profile「${pname}」的来源目录`);
      setBusy(false);
      startingRef.current = false;
      return;
    }
    try {
      // 启动前查孤儿 node（同 bin.js × 同 profile 精确匹配）；有则弹窗手动确认
      const orphans = (await api.findOrphanNodes(eid, pname).catch(() => [])) ?? [];
      if (orphans.length > 0) {
        setOrphanPrompt({ envId: eid, profile: pname, pdir, list: orphans });
        setBusy(false);
        startingRef.current = false;
        return;
      }
      await startAndPoll(eid, pname, pdir);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      startingRef.current = false;
    }
  };

  // ==================== 启动后自动启动选中的 Profile（设置：autoStartProfile） ====================
  // 每次软件启动生效一次；等待 Profile 扫描完成 + 选中恢复后触发，走「启动」按钮同一条链路
  const [appSettings, setAppSettings] = useState<Settings | null>(null);
  const autoStartDoneRef = useRef(false);
  const autoStartOfficialDoneRef = useRef(false);
  useEffect(() => {
    api.getSettings().then((s) => setAppSettings(s ?? null)).catch(() => {});
  }, []);

  // 启动后自动启动官方桌面端（设置：autoStartOfficialDesktop）
  // 每次软件启动生效一次；已安装且未运行时拉起，未安装则静默跳过
  useEffect(() => {
    if (autoStartOfficialDoneRef.current) return;
    if (!appSettings) return;
    autoStartOfficialDoneRef.current = true;
    if (!appSettings.autoStartOfficialDesktop) return;
    void (async () => {
      try {
        const st = await api.getOfficialDesktopStatus().catch(() => null);
        if (!st) return;
        if (st.running) {
          setInfo("官方桌面端已在运行，跳过自动启动");
          return;
        }
        if (!st.exePath) {
          setInfo("已开启启动后自动启动官方桌面端，但未检测到 DeepSeek Harness");
          return;
        }
        const pid = await api.startOfficialDesktop(st.exePath);
        const now = await api.getOfficialDesktopStatus().catch(() => null);
        if (now) setOfficialDesktopStatus(now);
        setInfo(`已自动启动官方桌面客户端（PID ${pid}）`);
      } catch (e) {
        setError(`自动启动官方桌面端失败：${String(e)}`);
      }
    })();
  }, [appSettings]);
  useEffect(() => {
    if (autoStartDoneRef.current) return;
    if (!appSettings?.autoStartProfile) return;
    if (!profilesReady || isDesktopProfile || !selectedEnv || !selectedProfile) return;
    // 只有「用户上次选中」的 profile 才自动启动；扫描锚定回退到第一项不算
    const storedProf = localStorage.getItem("dshpm-sel-profile") ?? "";
    if (!storedProf || selectedProfile !== storedProf) {
      autoStartDoneRef.current = true;
      return;
    }
    const storedDir = localStorage.getItem("dshpm-sel-profile-dir") ?? "";
    const dir =
      profiles.find((x) => x.name === selectedProfile && (!storedDir || x.profilesDir === storedDir))
        ?.profilesDir ?? storedDir;
    if (!dir) {
      autoStartDoneRef.current = true;
      return;
    }
    autoStartDoneRef.current = true;
    // 已在运行 → 跳过（认领机制会接上状态，不重复拉起）
    if (runnings.some((r) => r.profile === selectedProfile && r.profilesDir === dir)) {
      setInfo(`Profile「${selectedProfile}」已在运行，跳过自动启动`);
      return;
    }
    // 孤儿进程预检：自动模式不弹确认窗，跳过并提示（可手动点「启动」走确认流程）
    void (async () => {
      try {
        const orphans = (await api.findOrphanNodes(selectedEnv, selectedProfile).catch(() => [])) ?? [];
        if (orphans.length > 0) {
          setInfo(`Profile「${selectedProfile}」存在遗留进程，未自动启动（可手动点「启动」处理）`);
          return;
        }
        await handleStart(selectedEnv, selectedProfile, dir);
      } catch (e) {
        setError(`自动启动失败：${String(e)}`);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appSettings, profilesReady, selectedEnv, selectedProfile, profiles, runnings]);

  // 孤儿确认弹窗：清理并启动 / 直接启动 / 取消
  const startWithOrphanChoice = async (clean: boolean) => {
    const t = orphanPrompt;
    if (!t) return;
    if (startingRef.current) return; // 防抖：启动进行中忽略重复点击
    startingRef.current = true;
    setOrphanPrompt(null);
    setBusy(true);
    setError("");
    setInfo("");
    try {
      if (clean) {
        const failed = await api.killOrphans(t.list.map((x) => x.pid));
        if (failed.length > 0) {
          setInfo(`有 ${failed.length} 个残留进程未能清理（PID ${failed.join("、")}），继续启动`);
        }
        // taskkill 异步生效，稍等避免端口仍被占
        await new Promise((r) => setTimeout(r, 400));
      }
      await startAndPoll(t.envId, t.profile, t.pdir);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      startingRef.current = false;
    }
  };

  // 重启：先精确停止当前实例，再重新启动（自动模式下重新分配端口）
  const handleRestart = async () => {
    const eid = selectedEnv;
    const pname = selectedProfile;
    if (!eid || !pname || !curRun) return;
    setBusy(true);
    setError("");
    setInfo(`正在重启 ${pname}...`);
    try {
      // 停止用运行中实例自己的目录，启动也用同一目录（同名多来源时不串目录）
      await api.stopDsh(eid, pname, curRun.profilesDir || profileDirOf(pname));
      // 等旧进程完全退出后再启动（taskkill 异步生效）
      await new Promise((r) => setTimeout(r, 600));
      const list = await api.listRunning().catch(() => []);
      setRunnings(list);
      await startAndPoll(eid, pname, curRun.profilesDir || profileDirOf(pname));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async (envIdArg?: string, profileArg?: string, pdirArg?: string) => {
    const eid = envIdArg ?? selectedEnv;
    const pname = profileArg ?? selectedProfile;
    if (!eid || !pname) return;
    setBusy(true);
    try {
      const dir =
        pdirArg ??
        runnings.find(
          (r) => r.envId === eid && r.profile === pname && r.profilesDir === selectedProfilesDir,
        )?.profilesDir ??
        runnings.find((r) => r.envId === eid && r.profile === pname)?.profilesDir ??
        profileDirOf(pname);
      await api.stopDsh(eid, pname, dir);
      const list = await api.listRunning().catch(() => []);
      setRunnings(list);
      // 初始化中的 web 一并结束初始化状态
      if (pname === "web") {
        setInitRunning(false);
        setShowInitHint(false);
        setShowInitBtn(false);
      }
      setInfo(`已停止 ${pname}`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 官方桌面端启动
  const handleStartOfficialDesktop = async () => {
    setBusy(true);
    setError("");
    setInfo("正在拉起官方桌面客户端（DeepSeek Harness.exe）...");
    try {
      const pid = await api.startOfficialDesktop();
      setInfo(`已拉起官方桌面客户端（PID ${pid}）`);
      // 立即刷新状态
      const st = await api.getOfficialDesktopStatus().catch(() => null);
      if (st) setOfficialDesktopStatus(st);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 官方桌面端停止
  const handleStopOfficialDesktop = async () => {
    setBusy(true);
    setError("");
    setInfo("正在停止官方桌面客户端...");
    try {
      await api.stopOfficialDesktop();
      setInfo("已停止官方桌面客户端");
      const st = await api.getOfficialDesktopStatus().catch(() => null);
      if (st) setOfficialDesktopStatus(st);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 手动添加官方桌面端「额外扫描目录」：只追加候选，仍保留自动检测（进程/注册表/默认路径）
  const handlePickOfficialDesktopDir = async () => {
    try {
      const dir = await pickFolder("选择 DeepSeek Harness 安装目录（包含 DeepSeek Harness.exe）");
      if (!dir) return;
      setBusy(true);
      setError("");
      const st = await api.setOfficialDesktopDir(dir);
      setOfficialDesktopStatus(st);
      if (st.exePath) {
        setInfo(`已检测到官方桌面端：${st.exePath}`);
      } else {
        setInfo(`已添加额外扫描目录：${dir}`);
      }
    } catch (e) {
      setError(String(e));
      setBusy(false);
    } finally {
      setBusy(false);
    }
  };

  // 清除手动扫描目录：自动检测（运行进程/注册表/默认路径）照常生效
  const handleClearOfficialDesktopDir = async () => {
    setBusy(true);
    setError("");
    try {
      const st = await api.setOfficialDesktopDir(null);
      setOfficialDesktopStatus(st);
      setInfo("已清除手动扫描目录，仍会自动检测官方桌面端");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 打开官方桌面端版本回退弹窗：拉取可回退的历史版本
  const openRollbackDialog = async () => {
    setShowRollback(true);
    setRollbackLoading(true);
    setRollbackError("");
    setRollbackProgress(null);
    setRollbackVersions([]);
    setRollbackTarget(null);
    try {
      const list = await api.listOfficialDesktopRollbackVersions();
      setRollbackVersions(list);
      setRollbackTarget(list[0]?.version ?? null);
    } catch (e) {
      setRollbackError(String(e));
    } finally {
      setRollbackLoading(false);
    }
  };

  // 确认回退：后端负责停客户端、复用/下载官方安装包、校验签名并覆盖安装
  const doRollbackOfficialDesktop = async () => {
    if (!rollbackTarget || rollbackBusy) return;
    setRollbackBusy(true);
    setRollbackError("");
    setRollbackProgress(null);
    try {
      const now = await api.rollbackOfficialDesktop(rollbackTarget);
      setShowRollback(false);
      const st = await api.getOfficialDesktopStatus().catch(() => null);
      if (st) setOfficialDesktopStatus(st);
      // 官方自带组合包随版本变化，刷新当前插件列表
      await handleRefreshPlugins();
      setInfo(`官方桌面端已回退到 v${now}`);
    } catch (e) {
      setRollbackError(String(e));
    } finally {
      setRollbackBusy(false);
    }
  };

  // 拖拽排序：环境列表 / profile 列表（localStorage 持久化）
  const envReorder = useDragReorder(envs, (next) => {
    setEnvs(next);
    localStorage.setItem("dshpm-env-order", JSON.stringify(next.map((e) => e.id)));
  });
  const profileReorder = useDragReorder(profiles, (next) => {
    setProfiles(next);
    // 用 name::profilesDir 作为稳定 id（仅 name 会同名冲突、重启后顺序丢失）
    localStorage.setItem(
      "dshpm-prof-order",
      JSON.stringify(next.map((x) => `${x.name}::${x.profilesDir}`)),
    );
  });

  // 刷新：环境 + Profiles 都立刻重扫，列表与增删保持同步；
  // 同时重拉运行列表（后端 list_running_cmd 内置认领）——窗口不可见期间轮询被跳过时，
  // 点刷新也能立即接管放生/遗留实例并刷新运行状态
  const refreshAll = async () => {
    setError("");
    setInfo("");
    await Promise.all([
      loadEnvs(),
      loadProfiles(),
      api
        .listRunning()
        .then((l) => setRunnings(l ?? []))
        .catch(() => {}),
    ]);
    setInfo("已刷新：环境、Profile 与运行状态已重新扫描");
  };

  // M3：检查插件更新（并行查询 npm）
  const handleCheckUpdates = async () => {
    if (!canOperateProfile) return;
    setCheckingUpdates(true);
    setError("");
    setInfo("");
    try {
      const list = await api.checkUpdates(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir));
      setUpdates(list);
      const n = list.filter((u) => u.updatable).length;
      setInfo(n > 0 ? `发现 ${n} 个插件有新版本` : "所有插件均为最新版本");
    } catch (e) {
      setError(String(e));
      setUpdates(null);
    } finally {
      setCheckingUpdates(false);
    }
  };

  // 单独重新检测当前选中的 profile 的插件状态与列表（按当前范围：第三方 / 官方）
  const handleRefreshPlugins = async () => {
    if (!canOperateProfile) return;
    setRefreshingPlugins(true);
    try {
      const pdir = profileDirOf(activeProfile, activeProfileDir);
      if (pluginScope === "official") {
        const list = await api.listOfficialPlugins(envArg, activeProfile, pdir);
        setOfficialPlugins(list);
        setOfficialError("");
        setInfo(`已刷新官方插件：共 ${list.length} 个`);
      } else {
        const list = await api.listPlugins(envArg, activeProfile, pdir);
        setPlugins(list);
        setInfo(`已刷新插件状态：共 ${list.length} 个插件`);
      }
    } catch (e) {
      if (pluginScope === "official") {
        setOfficialPlugins([]);
        setOfficialError(String(e));
      } else {
        setError(String(e));
      }
    } finally {
      setRefreshingPlugins(false);
    }
  };

  // 切换管理范围：已安装/第三方插件 ↔ 官方自带插件（记忆由 useEffect 落盘）
  const switchPluginScope = (next: "third" | "official") => {
    setPluginScope(next);
    setPluginQuery("");
  };

  // 启停官方自带插件（写 profile 的 cordis.patch.yml）
  const applyOfficialToggle = async (op: OfficialPluginInfo, enabled: boolean) => {
    if (!canOperateProfile) return;
    const alsoBundle = enabled && !op.bundleEnabled;
    setBusy(true);
    setError("");
    try {
      await api.setOfficialPluginEnabled(
        envArg,
        activeProfile,
        profileDirOf(activeProfile, activeProfileDir),
        op.id,
        op.name,
        enabled,
      );
      const list = await api
        .listOfficialPlugins(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir))
        .catch(() => null);
      if (list) {
        setOfficialPlugins(list);
        setOfficialError("");
      }
      pushToast(
        enabled
          ? alsoBundle
            ? `已启用组合包 ${op.bundle} 与插件 ${op.id}`
            : `已启用官方插件 ${op.id}`
          : `已停用官方插件 ${op.id}`,
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 点官方插件开关：启用直接生效（组合包未启用时先确认整包开启）；停用先确认
  const handleToggleOfficial = (op: OfficialPluginInfo, enabled: boolean) => {
    if (!enabled) {
      setConfirmOfficialOff(op);
      return;
    }
    if (!op.bundleEnabled) {
      setConfirmOfficialNeedBundle(op);
      return;
    }
    void applyOfficialToggle(op, true);
  };

  // 启停整个官方组合包（改 profile 的 dsh.profile.bundles）
  const applyOfficialBundleToggle = async (bundle: OfficialPluginInfo, enabled: boolean) => {
    if (!canOperateProfile) return;
    setBusy(true);
    setError("");
    try {
      await api.setOfficialBundleEnabled(
        envArg,
        activeProfile,
        profileDirOf(activeProfile, activeProfileDir),
        bundle.bundle,
        enabled,
      );
      const list = await api
        .listOfficialPlugins(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir))
        .catch(() => null);
      if (list) {
        setOfficialPlugins(list);
        setOfficialError("");
      }
      pushToast(enabled ? `已启用官方组合包 ${bundle.name}` : bundle.filesMissing
                ? `已从启用清单移除缺失组合包 ${bundle.name}`
                : `已停用官方组合包 ${bundle.name}`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleOfficialBundle = (bundle: OfficialPluginInfo, enabled: boolean) => {
    if (!enabled) {
      setConfirmOfficialBundleOff(bundle);
      return;
    }
    void applyOfficialBundleToggle(bundle, true);
  };

  // 启停开关（写 cordis.patch.yml）
  const handleTogglePlugin = async (p: PluginInfo, enabled: boolean) => {
    if (!canOperateProfile) return;
    setBusy(true);
    setError("");
    try {
      await api.setPluginEnabled(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir), p.name, enabled);
      // 刷新列表
      const list = await api.listPlugins(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir)).catch(() => null);
      if (list) setPlugins(list);
      pushToast(enabled ? `已启用 ${p.name}` : `已停用 ${p.name}`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 更新单个插件到最新版
  const handleUpdatePlugin = async (p: PluginInfo, latest: string) => {
    if (!canOperateProfile) return;
    setUpdatingName(p.name);
    setError("");
    setInfo(`正在更新 ${p.name} → ${latest}...`);
    try {
      const r = await api.installPlugin(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir), `${p.name}@${latest}`);
      if (r.success) {
        setInfo(`已更新 ${p.name} → ${latest}`);
      } else {
        setError(`更新失败（退出码 ${r.exitCode ?? "?"}）：${r.summary}`);
      }
      // 刷新插件列表与更新信息
      const list = await api.listPlugins(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir)).catch(() => null);
      if (list) setPlugins(list);
      const up = await api.checkUpdates(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir)).catch(() => null);
      if (up) setUpdates(up);
    } catch (e) {
      setError(String(e));
    } finally {
      setUpdatingName(null);
    }
  };

  // 卸载插件（需二次确认）
  const doUninstall = async () => {
    if (!canOperateProfile || !confirmUninstall) return;
    const name = confirmUninstall.name;
    setConfirmUninstall(null);
    setBusy(true);
    setError("");
    setInfo(`正在卸载 ${name}...`);
    try {
      const r = await api.removePlugin(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir), name);
      if (r.success) {
        setInfo(`已卸载 ${name}`);
      } else {
        setError(`卸载失败（退出码 ${r.exitCode ?? "?"}）：${r.summary}`);
      }
      const list = await api.listPlugins(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir)).catch(() => null);
      if (list) setPlugins(list);
      setUpdates(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 导出 profile：**立即弹窗**，node_modules 体积后台算（算好再填进去）
  //
  // 旧实现在弹窗前 `await profileNodeModulesSize(...)`：那是一次全量磁盘递归，
  // 实测 3.3 万文件 / 693MB 要 16~21 秒，用户点了导出要干等十几秒才见到弹窗。
  const handleExport = async (profile: string, pdirHint?: string) => {
    if (!selectedEnv) return;
    // 行内导出自带该列表项自己的来源目录（同名多来源 profile 精确到此目录）
    const pdir =
      pdirHint ?? profiles.find((x) => x.name === profile)?.profilesDir ?? "";
    setExportTarget({ profile, profilesDir: pdir, nmSize: null });
    try {
      const nmSize = await api.profileNodeModulesSize(selectedEnv, profile, pdir);
      // 只在弹窗还停在同一 profile 上时回填（用户可能已关掉或换了目标）
      setExportTarget((cur) =>
        cur && cur.profile === profile && cur.profilesDir === pdir ? { ...cur, nmSize } : cur,
      );
    } catch {
      // 体积只是提示信息，拿不到就当 0，不打断导出流程
      setExportTarget((cur) =>
        cur && cur.profile === profile && cur.profilesDir === pdir ? { ...cur, nmSize: 0 } : cur,
      );
    }
  };

  const doExport = async (excludeNodeModules: boolean) => {
    if (!selectedEnv || !exportTarget) return;
    setExporting("zip");
    setError("");
    setInfo("");
    try {
      const defaultName = `${exportTarget.profile}.zip`;
      const path = await pickSaveZipPath(defaultName);
      if (!path) return; // 用户取消
      const r = await api.exportProfile(selectedEnv, exportTarget.profile, exportTarget.profilesDir, path, excludeNodeModules);
      setInfo(
        `导出成功：${r.fileCount} 个文件，${formatSize(r.zipSize)}${r.skippedSymlinks.length ? `，跳过 symlink ${r.skippedSymlinks.length} 个` : ""}`,
      );
      api.openPath(path).catch(() => {});
    } catch (e) {
      setError(String(e));
    } finally {
      setExporting(null);
      setExportTarget(null);
    }
  };

  // 导入 profile：打开导入对话框（完整 zip / 整合包）
  const handleImport = async () => {
    if (!selectedEnv) return;
    setShowImportDialog(true);
  };

  // 导入完成后刷新 profile 列表（与「刷新」同一套重扫逻辑）；
  // 新导入的 profile 持久化置顶（后续仍可拖动调整，非固定）
  const refreshAfterImport = async (finalNames: string[], profilesDir?: string) => {
    if (finalNames.length > 0 && profilesDir) {
      const newIds = finalNames.map((n) => `${n}::${profilesDir}`);
      localStorage.setItem(
        "dshpm-prof-order",
        JSON.stringify(prependOrder(readStoredOrder("dshpm-prof-order"), newIds)),
      );
    }
    await loadProfiles();
    await loadNotes();
    if (finalNames.length > 0) {
      setSelectedProfile(finalNames[0]);
    }
  };

  // 重命名：打开前预检（desktop 禁改 / 运行中提示），执行后迁移排序与选中并刷新
  const openRename = (p: ProfileInfo) => {
    if (p.name.toLowerCase() === "desktop") {
      setError("「desktop」是官方桌面客户端专属 Profile，不能重命名");
      return;
    }
    if (runnings.some((r) => r.profile === p.name && r.profilesDir === p.profilesDir)) {
      setError(`「${p.name}」正在运行，请先停止该实例后再重命名`);
      return;
    }
    setRenameTarget({ name: p.name, profilesDir: p.profilesDir });
  };

  // 右键行菜单：点击页面任意处关闭（菜单容器自身 stopPropagation）
  useEffect(() => {
    if (!rowMenu) return;
    const close = () => setRowMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [rowMenu]);

  const doRename = async (newName: string) => {
    if (!selectedEnv || !renameTarget) return;
    const { name: oldName, profilesDir } = renameTarget;
    await api.renameProfile(selectedEnv, oldName, newName, profilesDir);
    // 列表排序 key 迁移（name::dir → newName::dir，保持原位置不丢）
    const oldId = `${oldName}::${profilesDir}`;
    const newId = `${newName}::${profilesDir}`;
    localStorage.setItem(
      "dshpm-prof-order",
      JSON.stringify(readStoredOrder("dshpm-prof-order").map((id) => (id === oldId ? newId : id))),
    );
    // 选中记忆跟着改（同名不同来源只动本目录的）
    if (selectedProfile === oldName && selectedProfilesDir === profilesDir) {
      setSelectedProfile(newName);
    }
    setRenameTarget(null);
    pushToast(`已重命名：${oldName} → ${newName}`);
    await loadProfiles();
  };

  // 导出整合包：.dspack v3（DSH-PackForge 规范）
  const doExportPack = async (
    packName: string,
    packVersion: string,
    displayName: string,
    dshHint?: string,
  ) => {
    if (!selectedEnv || !exportTarget) return;
    setExporting("pack");
    setError("");
    setInfo("");
    try {
      const name = packName.trim() || exportTarget.profile;
      const version = packVersion.trim() || "1.0.0";
      const defaultName = `${name}-${version}.dspack`;
      const path = await pickSavePackPath(defaultName);
      if (!path) return; // 用户取消
      const r = await api.exportPack(
        selectedEnv,
        exportTarget.profile,
        exportTarget.profilesDir,
        path,
        name,
        version,
        displayName,
        dshHint?.trim() || undefined,
      );
      setInfo(
        `整合包导出成功：${r.fileCount} 个文件，${formatSize(r.zipSize)}，SHA-256 ${r.sha256.slice(0, 12)}…` +
          (dshHint ? ` · 适配 DSH ${dshHint}` : ""),
      );
      api.openPath(path).catch(() => {});
    } catch (e) {
      setError(String(e));
    } finally {
      setExporting(null);
      setExportTarget(null);
    }
  };

  // 复制并重命名 profile 副本（同目录，自动 -1 递增；node_modules 一并复制，立即可用）
  const doClone = async () => {
    if (!selectedEnv || !exportTarget || busy || exporting !== null) return;
    setExporting("clone");
    try {
      const newName = await api.cloneProfile(selectedEnv, exportTarget.profile, exportTarget.profilesDir);
      setInfo(`已复制为副本「${newName}」（与「${exportTarget.profile}」同目录，node_modules 已一并复制）`);
      loadProfiles();
      setExportTarget(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setExporting(null);
    }
  };

  // 添加本地 profile 扫描目录
  const handleAddScanDir = async () => {
    const path = await pickFolder("选择要扫描的 DSH_HOME 或 profiles 目录");
    if (!path) return;
    setBusy(true);
    setError("");
    try {
      const entry = await api.addScanDir(path);
      setInfo(`已添加扫描目录：${entry.label}（${entry.profilesDir}）`);
      await loadEnvs();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 新建 profile（目标目录必须是 profiles 文件夹，由表单校验）
  const handleCreateProfile = async (name: string, profilesDir: string) => {
    if (!selectedEnv) return;
    setCreatingProfile(true);
    setError("");
    setInfo("");
    try {
      const r = await api.createProfile(selectedEnv, name, profilesDir);
      setInfo(`已创建 profile「${r.name}」于 ${profilesDir}（含默认 bundle，可直接启动）`);
      setShowCreateProfile(false);
      await loadProfiles();
      setSelectedProfile(r.name);
      setSelectedProfilesDir(profilesDir);
    } catch (e) {
      setError(String(e));
    } finally {
      setCreatingProfile(false);
    }
  };

  // 新建 profile 的默认目标目录：当前选中 profile 所在的 profiles 目录；
  // 未选中任何 profile 时用官方默认 DSH_HOME/profiles（~/.dsh/profiles）
  const createDefaultDir =
    (selectedProfile ? profileDirOf(activeProfile, activeProfileDir) : "") || paths?.defaultProfilesDir || "";

  // F12 打开开发者工具（生产包亦可用）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F12") {
        e.preventDefault();
        api.openDevTools().catch(() => {});
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 无 profile 持续 10s：同时出现「初始化」按钮 + 横幅（点叉只关横幅；有 profile 后一起消失）
  useEffect(() => {
    if (isDesktopProfile) {
      setShowInitHint(false);
      setShowInitBtn(false);
      return;
    }
    if (envs.length > 0 && profiles.length === 0) {
      const t = setTimeout(() => {
        setShowInitHint(true);
        setShowInitBtn(true);
      }, 10000);
      return () => clearTimeout(t);
    }
    setShowInitHint(false);
    setShowInitBtn(false);
  }, [envs.length, profiles.length, isDesktopProfile]);

  // 初始化便携环境（Node LTS + pnpm + 便携 Git 到 %AppData%\dsh-plugin-manager\runtime）
  // 通过 install-log 事件流显示进度，避免看起来像卡死
  const handleInitPortable = async () => {
    setInitingPortable(true);
    setError("");
    setInfo("正在初始化便携环境（下载 Node.js LTS + pnpm，缺 Git 时一并下载便携 Git）…");
    setPortableLogs([]);
    let unLog: (() => void) | undefined;
    try {
      const { listen } = await import("@tauri-apps/api/event");
      unLog = await listen<{ line: string; kind?: string }>("install-log", (e) => {
        const line = e.payload?.line ?? "";
        setPortableLogs((prev) => [...prev.slice(-30), line]);
        setInfo(`便携环境初始化中：${line}`);
      }).catch(() => undefined);
    } catch {
      /* 非 Tauri 环境忽略 */
    }
    try {
      const msg = await api.initPortableRuntime();
      setPortableReady(true);
      api
        .checkPortableGit()
        .then((s) => setGitStatus(s || "none"))
        .catch(() => setGitStatus("none"));
      setPortableBannerOpen(true);
      setInfo(`✅ 运行环境就绪 — ${msg}`);
    } catch (e) {
      setPortableReady(false);
      setError(`初始化便携环境失败：${e}（可更换 GitHub/npm 镜像后再次点「初始化环境」重试）`);
    } finally {
      unLog?.();
      setInitingPortable(false);
    }
  };

  // 打开「下载 DSH」前强制检查便携包与 Git；缺失则走初始化
  const openDshDownload = async () => {
    try {
      const [ok, git] = await Promise.all([api.checkPortableRuntime(), api.checkPortableGit()]);
      setPortableReady(!!ok);
      setGitStatus(git || "none");
      if (!ok || git === "none" || git === "missing") {
        await handleInitPortable();
        return;
      }
    } catch {
      /* 检测失败按缺失处理 */
    }
    setShowDshDownload(true);
  };

  // 一键初始化：用本地 dsh 启动内置 web profile（dsh 首次运行自动创建并初始化）
  const handleInitProfile = async () => {
    if (!selectedEnv) return;
    setCreatingProfile(true);
    setInitRunning(true);
    setError("");
    setInfo("正在初始化并启动默认 web profile（dsh 首次运行会自动创建）...");
    try {
      // 只启动一次（勿再 startDsh + startAndPoll 双开）
      await startAndPoll(selectedEnv, "web", "");
      api.listRunning().then((l) => setRunnings(l ?? [])).catch(() => {});
      const ps = await api.listAllProfiles().catch(() => []);
      setProfiles(applyKnownSizes(ps));
      setSelectedProfile("web");
      setShowInitHint(false);
      setShowInitBtn(false);
    } catch (e) {
      setInitRunning(false);
      setError(String(e));
    } finally {
      setCreatingProfile(false);
    }
  };

  // 停止初始化进程（与右栏「■ 停止」同一套逻辑）
  const handleStopInit = async () => {
    if (!selectedEnv) return;
    setError("");
    setInfo("正在停止初始化进程...");
    try {
      await api.stopDsh(selectedEnv, "web", profileDirOf("web") || "");
      setInfo("初始化进程已停止");
      api.listRunning().then((l) => setRunnings(l ?? [])).catch(() => {});
      const ps = await api.listAllProfiles().catch(() => []);
      setProfiles(applyKnownSizes(ps));
    } catch (e) {
      setError(String(e));
    } finally {
      setCreatingProfile(false);
      setShowInitHint(false);
      setShowInitBtn(false);
      setInitRunning(false);
    }
  };

  // 删除 profile（二次确认后执行）
  const doDeleteProfile = async () => {
    if (!selectedEnv || !confirmDeleteProfile) return;
    const name = confirmDeleteProfile.name;
    // 必须用该 profile 自己的来源目录；selectedProfilesDir 可能为空（新建/导入后曾被置空）
    const pdir = confirmDeleteProfile.profilesDir;
    setConfirmDeleteProfile(null);
    setDeletingProfile(true);
    setError("");
    setInfo(`正在删除 profile「${name}」...`);
    try {
      await api.deleteProfile(selectedEnv, name, pdir);
      setInfo(`已删除 profile「${name}」`);
      // 重扫列表；loadProfiles 会把失效选中项自动切到剩余第一个
      await loadProfiles();
    } catch (e) {
      setError(String(e));
    } finally {
      setDeletingProfile(false);
    }
  };

  // M4：依赖健康检查
  const handleCheckDeps = async () => {
    if (!canOperateProfile) return;
    setCheckingDeps(true);
    setError("");
    setInfo("");
    try {
      const list = await api.checkDeps(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir));
      setDeps(list);
      const missing = list.filter((d) => !d.installed).length;
      setInfo(missing > 0 ? `发现 ${missing} 个依赖缺失` : "依赖完整，全部已安装");
    } catch (e) {
      setError(String(e));
      setDeps(null);
    } finally {
      setCheckingDeps(false);
    }
  };

  // M4：修复依赖（dsh plugin install = pnpm install）
  const handleFixDeps = async () => {
    if (!canOperateProfile) return;
    setFixingDeps(true);
    setError("");
    setInfo("正在修复依赖（pnpm install）...");
    try {
      const r = await api.fixDeps(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir));
      if (r.success) {
        setInfo("依赖修复完成");
      } else {
        setError(`修复失败（退出码 ${r.exitCode ?? "?"}）：${r.summary}`);
      }
      const list = await api.checkDeps(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir)).catch(() => null);
      if (list) setDeps(list);
    } catch (e) {
      setError(String(e));
    } finally {
      setFixingDeps(false);
    }
  };

  // M4：扫描残留
  const handleScanJunk = async () => {
    if (!canOperateProfile) return;
    setScanningJunk(true);
    setError("");
    setInfo("");
    try {
      const list = await api.scanJunk(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir));
      setJunk(list);
      if (list.length === 0) setInfo("未发现可清理的残留缓存");
    } catch (e) {
      setError(String(e));
      setJunk(null);
    } finally {
      setScanningJunk(false);
    }
  };

  // M4：清理残留（全部）
  const handleCleanJunk = async () => {
    if (!canOperateProfile || !junk || junk.length === 0) return;
    setCleaningJunk(true);
    setError("");
    setInfo("正在清理残留缓存...");
    try {
      const names = junk.map((j) => j.name);
      const removed = await api.cleanJunk(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir), names);
      setInfo(`已清理 ${removed.length} 项`);
      setJunk(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setCleaningJunk(false);
    }
  };

  // 扫描 dsh 本体（自动探测其中安装的 dsh 可执行文件）
  const handleAddDshScan = async () => {
    const path = await pickFolder("选择包含 dsh 本体的目录（如全局 npm 目录、项目 node_modules 或 DSH Desktop 安装目录）");
    if (!path) return;
    setBusy(true);
    setError("");
    setInfo("");
    try {
      const added = await api.addDshScanDir(path);
      if (added.length > 0) {
        setInfo(`扫描发现 ${added.length} 个 dsh 本体：${added.map((e) => e.name).join("、")}`);
      } else {
        setInfo("扫描完成，但未发现新的 dsh 本体");
      }
      await loadEnvs();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 板块帮助弹窗（"DSH 环境" / "Profiles" 的问号按钮）
  const [helpTopic, setHelpTopic] = useState<"envs" | "profiles" | null>(null);

  // 官方桌面端工作区固定使用桌面端哨兵环境（不能误用之前在 CLI / Web 工作区选中的普通环境），
  // 并带上官方桌面客户端当前版本，供安装对话框展示目标与做兼容性预检。
  const selectedEnvObj: DshEnv | null = isDesktopProfile
    ? { ...DESKTOP_PSEUDO_ENV, version: officialDesktopStatus?.version || "—" }
    : envs.find((e) => e.id === selectedEnv) ?? null;
  // 右栏标题的 DSH 版本：desktop profile 不依赖环境，固定显示「官方桌面版本」；否则用选中环境的版本号，未选中显示占位
  const dshVersionLabel = isDesktopProfile ? "官方桌面版本" : selectedEnvObj?.version || "未选中";

  // 指定环境是否可启动（绑定 dsh 运行时）
  const envCanStart = (envId: string) => {
    const e = envs.find((x) => x.id === envId);
    return !!e && !!e.runCommand.trim();
  };
  // 当前选中 env×profile 的运行实例（目录以列表解析为准，避免 selectedProfilesDir 为空时匹配失败）
  const curPdir = profileDirOf(activeProfile, activeProfileDir);
  const curRun =
    runnings.find(
      (r) =>
        r.envId === selectedEnv &&
        r.profile === selectedProfile &&
        (!curPdir || r.profilesDir === curPdir),
    ) ?? null;

  const fileButtons = paths
    ? [
        ...(paths.profileDir ? [{ label: "当前 Profile 目录", path: paths.profileDir }] : []),
        { label: "DSH_HOME", path: paths.dshHome ?? paths.homeDir },
        { label: "Profiles 目录", path: paths.profilesDir },
        { label: "日志目录", path: paths.logsDir },
        { label: "会话目录", path: paths.sessionsDir },
        { label: "dsh 可执行文件", path: paths.binPath },
      ].filter((b) => b.path)
    : [];

  return (
    <div className="app">
      {/* 顶部居中 Toast：轻量操作反馈，自动消失（错误仍走顶部 banner） */}
      <div className="toast-wrap" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
      <header className="topbar">
        <div className="brand">
          <span className="logo">◈</span>
          <h1>DSH Manager</h1>
          <div className="workspace-switch" role="tablist" aria-label="工作区切换">
            <button
              type="button"
              role="tab"
              aria-pressed={isDesktopProfile}
              className={`ws-opt ${isDesktopProfile ? "active" : ""}`}
              onClick={() => setWorkspaceMode("desktop")}
              title="官方桌面端：只管理官方桌面客户端自带的 desktop Profile"
            >
              官方桌面端
            </button>
            <button
              type="button"
              role="tab"
              aria-pressed={!isDesktopProfile}
              className={`ws-opt ${!isDesktopProfile ? "active" : ""}`}
              onClick={() => setWorkspaceMode("cli")}
              title="CLI / Web：选择环境与 Profile，启动并管理多个实例"
            >
              CLI / Web
            </button>
          </div>
        </div>
        <div className="topbar-actions">
          <button className="btn ghost" onClick={() => setShowSettings(true)} title="设置（镜像源 / DSH 下载目录）">
            <Icon name="gear" /> 设置
          </button>
          <button className="btn ghost" onClick={refreshAll} disabled={busy}>
            <Icon name="refresh" /> 刷新
          </button>
        </div>
      </header>

      {error && (
        <div className="banner error">
          <span><Icon name="warning" size={12} /> {error}</span>
          <button className="btn tiny" onClick={() => setError("")}>×</button>
        </div>
      )}
      {info && (
        <div className="banner info">
          <span><Icon name="info" size={12} /> {info}</span>
          <button className="btn tiny" onClick={() => setInfo("")}>×</button>
        </div>
      )}
      {!isDesktopProfile && needInit && (
        <div className="banner warn">
          <span>
            ⚡ 未检测到可用的运行环境（
            {[
              portableReady === false && "Node.js 24+ / npm / pnpm",
              gitMissing && "Git（github:/git+ 依赖需要）",
            ]
              .filter(Boolean)
              .join("、")}
            ）。请点
            <b>「初始化环境」</b>
            自动下载安装到 <code>%AppData%\dsh-plugin-manager\runtime\</code>
            ，不改动系统 PATH{gitMissing && "；无需安装系统 Git"}。
            {initingPortable && portableLogs.length > 0 && (
              <span style={{ display: "block", opacity: 0.85, marginTop: 4, fontFamily: "Consolas, monospace" }}>
                {portableLogs[portableLogs.length - 1]}
              </span>
            )}
          </span>
          <button
            className="btn tiny danger"
            disabled={initingPortable}
            onClick={handleInitPortable}
          >
            {initingPortable ? "初始化中…" : "⚡ 初始化环境"}
          </button>
        </div>
      )}
      {!isDesktopProfile && portableReady === true && !gitMissing && portableBannerOpen && (
        <div className="banner ready">
          <span>
            ✅ 运行环境就绪：Node.js + pnpm 可用
            {gitStatus === "system" ? "（Git 用系统自带）" : ""}
          </span>
          <button className="btn tiny" onClick={() => setPortableBannerOpen(false)}>×</button>
        </div>
      )}
      {!isDesktopProfile && showInitHint && envs.length > 0 && profiles.length === 0 && (
        <div className="banner info">
          <span>
            <Icon name="info" size={12} /> 当前没有 profile，请点击中栏「初始化」按钮完成初始化（dsh 会自动创建默认 web profile）
          </span>
          <button className="btn tiny" onClick={() => setShowInitHint(false)} title="关闭提示">×</button>
        </div>
      )}

      <main className={`layout${isDesktopProfile ? " desktop-mode" : ""}`}>
        {/* 桌面工作区：左栏只放官方桌面端控制（无中栏 Profile 列表） */}
        {isDesktopProfile && (
          <section className="panel desktop-side">
            <div className="panel-title">
              <h2><Icon name="desktop" size={14} /> 官方桌面端</h2>
              <span className="tag">desktop</span>
            </div>
            <div className="env-list desktop-side-body">
              <div className={`desktop-card ${desktopMissing ? "missing" : officialDesktopStatus?.running ? "running" : "stopped"}`}>
                <div className="desktop-app-head">
                  <div className="desktop-app-icon">
                    <Icon name="desktop" size={22} />
                  </div>
                  <div className="desktop-app-info">
                    <div className="desktop-app-name">DeepSeek Harness</div>
                    <div className="desktop-app-sub">官方桌面客户端</div>
                  </div>
                </div>

                <div className="desktop-status-block">
                  <div className="desktop-label">客户端状态</div>
                  {officialDesktopStatus?.running ? (
                    <span className="pill running desktop-pill" title={`官方桌面客户端正在运行（PID ${officialDesktopStatus.pid}）`}>
                      ● 运行中（官方桌面）{officialDesktopStatus.pid ? ` PID ${officialDesktopStatus.pid}` : ""}
                    </span>
                  ) : (
                    <span className="pill stopped desktop-pill">
                      {desktopMissing ? "○ 未检测到客户端" : "○ 未运行"}
                    </span>
                  )}
                </div>

                <div className="desktop-meta-row">
                  <span className="desktop-meta-label">当前版本</span>
                  <div className="desktop-version-row">
                    <span className="desktop-version-val">
                      {officialDesktopStatus?.version ? `v${officialDesktopStatus.version}` : "—"}
                    </span>
                    {officialDesktopStatus?.version && !desktopMissing && (
                      <button
                        className="btn tiny desktop-rollback-btn"
                        onClick={() => void openRollbackDialog()}
                        disabled={busy}
                        title="查看可回退的历史版本并覆盖安装（不改动 desktop Profile）"
                      >
                        版本回退
                      </button>
                    )}
                  </div>
                </div>

                {officialDesktopStatus?.exePath && (
                  <div className="desktop-meta-row" title={officialDesktopStatus.exePath}>
                    <div className="desktop-meta-head">
                      <span className="desktop-meta-label">程序位置</span>
                      {!officialDesktopStatus?.manualDir && (
                        <button
                          className="desktop-inline-btn"
                          onClick={() => void handlePickOfficialDesktopDir()}
                          disabled={busy}
                          title="手动添加一个额外安装目录参与扫描（仍自动检测其他位置）"
                        >
                          手动指定
                        </button>
                      )}
                    </div>
                    <span className="desktop-meta-val">{officialDesktopStatus.exePath}</span>
                  </div>
                )}
                {officialDesktopStatus?.manualDir && (
                  <div className="desktop-meta-row" title={officialDesktopStatus.manualDir}>
                    <div className="desktop-meta-head">
                      <span className="desktop-meta-label">额外扫描目录</span>
                      <span className="desktop-inline-actions">
                        <button
                          className="desktop-inline-btn"
                          onClick={() => void handlePickOfficialDesktopDir()}
                          disabled={busy}
                          title="更换手动添加的扫描目录"
                        >
                          更改
                        </button>
                        <button
                          className="desktop-inline-btn"
                          onClick={() => void handleClearOfficialDesktopDir()}
                          disabled={busy}
                          title="清除手动扫描目录（仍会自动检测进程、注册表和默认路径）"
                        >
                          清除
                        </button>
                      </span>
                    </div>
                    <span className="desktop-meta-val">{officialDesktopStatus.manualDir}</span>
                  </div>
                )}
                {desktopProfileDir && (
                  <div className="desktop-meta-row" title={desktopProfileDir}>
                    <span className="desktop-meta-label">Profile 目录</span>
                    <span className="desktop-meta-val">{desktopProfileDir}</span>
                  </div>
                )}

                <div className="desktop-actions">
                  {desktopMissing ? (
                    <>
                      <a
                        className="btn primary desktop-btn"
                        href={DESKTOP_DOWNLOAD_URL}
                        onClick={(ev) => {
                          ev.preventDefault();
                          api.openUrl(DESKTOP_DOWNLOAD_URL).catch((x) => setError(String(x)));
                        }}
                        title="打开浏览器前往 DeepSeek Harness 官网下载"
                      >
                        <Icon name="download" /> 去官网下载
                      </a>
                      <button
                        className="btn desktop-btn"
                        onClick={() => void handlePickOfficialDesktopDir()}
                        disabled={busy}
                        title="手动指定包含 DeepSeek Harness.exe 的安装目录；仅追加扫描，不影响自动检测"
                      >
                        <Icon name="folder" /> 手动指定安装位置
                      </button>
                    </>
                  ) : officialDesktopStatus?.running ? (
                    <button
                      className="btn danger desktop-btn"
                      onClick={handleStopOfficialDesktop}
                      disabled={busy}
                      title="停止运行中的官方桌面客户端（DeepSeek Harness.exe）"
                    >
                      ⏹ 停止官方桌面
                    </button>
                  ) : (
                    <button
                      className="btn primary desktop-btn"
                      onClick={handleStartOfficialDesktop}
                      disabled={busy}
                      title="启动官方桌面客户端（DeepSeek Harness.exe）"
                    >
                      <Icon name="play" /> 启动官方桌面
                    </button>
                  )}
                  {desktopProfileDir && (
                    <button
                      className="btn desktop-btn"
                      onClick={() => api.openPath(desktopProfileDir).catch((x) => setError(String(x)))}
                      title="打开官方桌面端 Profile 目录"
                    >
                      <Icon name="folder" /> 打开 Profile 目录
                    </button>
                  )}
                </div>

                <div className="desktop-note">
                  <Icon name="info" size={13} />
                  <span>
                    {desktopMissing
                      ? "未检测到官方桌面客户端（DeepSeek Harness.exe）。可前往官网下载安装；如果已装在非默认位置，点击「手动指定安装位置」把它添加为额外扫描目录。"
                      : officialDesktopStatus?.running
                        ? "官方桌面端正在运行中。在此添加、卸载或切换插件开关，桌面端将通过文件监听（HMR）在线热重载，无需重启！"
                        : officialDesktopStatus?.exePath
                          ? "已检测到官方客户端程序。点击「启动官方桌面」即可打开。"
                          : "正在检测官方桌面客户端…"}
                  </span>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* 左：环境列表（CLI / Web 工作区） */}
        {!isDesktopProfile && (
        <section className="panel">
          <div className="panel-title">
            <h2>DSH 环境</h2>
            <div className="title-actions">
              {needInit || initingPortable ? (
                <button
                  className="btn tiny danger"
                  disabled={initingPortable}
                  onClick={handleInitPortable}
                  title="下载并安装便携环境（Node.js LTS + pnpm；缺 Git 时一并装便携 Git）到 %AppData%\dsh-plugin-manager\runtime"
                >
                  {initingPortable ? "初始化中…" : "⚡ 初始化环境"}
                </button>
              ) : (
                <button
                  className="btn tiny"
                  onClick={openDshDownload}
                  title="下载并安装 DSH 多版本到指定目录（需已初始化便携环境）"
                >
                  <Icon name="download" /> 下载DSH
                </button>
              )}
              <button className="btn tiny" onClick={handleAddDshScan} disabled={busy} title="把电脑上已安装的 dsh（CLI / DSH Desktop 内置 / 本地项目）添加为可启动、可装插件的环境">
                <Icon name="plus" /> 扫本体
              </button>
              <button className="help-btn" onClick={() => setHelpTopic("envs")} title="DSH 环境使用说明">?</button>
            </div>
          </div>
          <div className="env-list" ref={envReorder.listRef}>
            {/* 首屏骨架屏：扫描期间先给结构感，别只留一行字干等（对齐中栏） */}
            {!envsReady && envs.length === 0 && (
              <div className="skeleton-list" aria-label="正在扫描 DSH 环境">
                {[0, 1, 2].map((i) => (
                  <div className="skeleton-card" key={i}>
                    <div className="skeleton-line w40" />
                    <div className="skeleton-line w70" />
                    <div className="skeleton-line w30" />
                  </div>
                ))}
              </div>
            )}
            {envsReady && envs.length === 0 && (
              <div className="msteps" aria-label="首次使用指引">
                <div className="onboard-lead">首次使用，分两步：</div>
                <OnboardMiniStep
                  state={runtimeReady ? "done" : "current"}
                  n={1}
                  title="准备运行环境"
                  desc={runtimeReady ? "Node.js + pnpm 已就绪" : "Node.js + pnpm（缺 Git 自动带上），自动下载到本软件数据目录，不改动系统配置"}
                >
                  {!runtimeReady && (
                    <div className="mini-btns">
                      <button
                        className="btn primary"
                        onClick={handleInitPortable}
                        disabled={initingPortable}
                        title="下载并安装便携环境（Node.js LTS + pnpm；缺 Git 时一并装便携 Git）到 %AppData%\dsh-plugin-manager\runtime"
                      >
                        {initingPortable ? "初始化中…" : "⚡ 一键初始化环境"}
                      </button>
                    </div>
                  )}
                </OnboardMiniStep>
                <OnboardMiniStep
                  state={runtimeReady ? "current" : "pending"}
                  n={2}
                  title="获取 DSH 环境"
                  desc="下载官方多版本共存，或扫描电脑上已安装的 DSH"
                >
                  <div className="mini-btns">
                    <button className="btn" onClick={openDshDownload} title="下载并安装 DSH 多版本到指定目录（运行环境未就绪时会自动先初始化）">
                      ⬇ 下载 DSH
                    </button>
                    <button
                      className="btn"
                      onClick={handleAddDshScan}
                      disabled={busy}
                      title="把电脑上已安装的 dsh（CLI / DSH Desktop 内置 / 本地项目）添加为可启动、可装插件的环境"
                    >
                      🔍 扫描已装的 DSH
                    </button>
                  </div>
                </OnboardMiniStep>
              </div>
            )}
            {envs.map((env, i) => {
              const insts = runnings.filter((r) => r.envId === env.id);
              return (
                <div
                  key={env.id}
                  className={`env-item drag-item ${env.id === selectedEnv ? "active" : ""}${envReorder.dragCls(i)}`}
                  {...envReorder.bind(i)}
                  onClick={() => setSelectedEnv(env.id)}
                >
                  <div className="env-name">
                    <span className="drag-handle" title="拖动排序">☰</span>
                    <span className={`dot ${env.source === "globalCli" ? "global" : env.source === "manual" ? "manual" : "scan"}`} />
                    {env.name}
                  </div>
                  <div className="env-meta">
                    dsh {env.version} ·{" "}
                    {env.source === "globalCli" ? "全局" : env.source === "manual" ? "手动" : "扫描目录"}
                  </div>
                  {env.binPath && (
                    <div className="env-meta dim" title="dsh 本体（程序）所在目录">
                      程序: {binDir(env.binPath)}
                    </div>
                  )}
                  {(env.source === "manual" || env.source === "scanDir") && (
                    <>
                      <button
                        className="btn tiny danger-inline"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmRemoveEnv({ env, isManual: env.source === "manual" });
                        }}
                      >
                        移除
                      </button>
                    </>
                  )}
                  {insts.length > 0 && (
                    <span
                      className="env-run-pill"
                      role="img"
                      aria-label={`运行中 ${insts.length} 个实例：${insts.map((r) => `${r.profile}@${r.port}`).join("、")}`}
                      data-tip={`运行中 ${insts.length} 个实例：${insts.map((r) => `${r.profile}@${r.port}`).join("、")}`}
                    >
                      ●{insts.length > 1 ? ` ${insts.length}` : ""}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </section>
        )}

        {/* 中：Profile 列表 */}
        {!isDesktopProfile && (
        <section className="panel">
          <div className="panel-title">
            <h2>Profiles</h2>
            <div className="title-actions">
              {initRunning ? (
                <button className="btn tiny init-btn" onClick={handleStopInit} disabled={creatingProfile || !selectedEnv} title="停止初始化启动的 DSH 进程">
                  结束初始化
                </button>
              ) : showInitBtn && envs.length > 0 && profiles.length === 0 ? (
                <button className="btn tiny init-btn" onClick={handleInitProfile} disabled={creatingProfile || !selectedEnv} title="用本地 dsh 启动内置 web profile（首次自动创建并初始化）">
                  初始化
                </button>
              ) : (
                <button className="btn tiny" onClick={() => setShowCreateProfile(true)} disabled={creatingProfile || !selectedEnv} title="新建空白 profile（含默认 bundle）">
                  <Icon name="plus" /> 新建
                </button>
              )}
              <button className="btn tiny" onClick={handleAddScanDir} disabled={busy} title="扫描本地 DSH_HOME 或 profiles 目录">
                <Icon name="plus" /> 扫Profile
              </button>
              <button className="btn tiny" onClick={handleImport} disabled={!selectedEnv}>
                <Icon name="import" /> 导入
              </button>
              <button className="help-btn" onClick={() => setHelpTopic("profiles")} title="Profiles 使用说明">?</button>
            </div>
          </div>
          <div className="profile-list" ref={profileReorder.listRef}>
            {/* 首屏骨架屏：扫描期间先给结构感，别只留一行字干等 */}
            {!profilesReady && profiles.length === 0 && (
              <div className="skeleton-list" aria-label="正在扫描 Profiles">
                {[0, 1, 2].map((i) => (
                  <div className="skeleton-card" key={i}>
                    <div className="skeleton-line w40" />
                    <div className="skeleton-line w70" />
                    <div className="skeleton-line w30" />
                  </div>
                ))}
              </div>
            )}
            {profilesReady && profiles.length === 0 && (envs.length === 0 ? (
              <div className="empty-state">
                <span className="stepchip dim">第 3 步 · 准备 Profile</span>
                <h3>等左侧两步完成后，来这里配置 Profile</h3>
                <p>Profile 是一套独立的插件集合与配置，到时候可以一键初始化、新建空白或导入整合包</p>
                <div className="arrow-hint">👈 现在，先从左栏的第 1 步开始</div>
              </div>
            ) : (
              <div className="empty-state">
                <span className="stepchip">第 3 步 · 当前</span>
                <h3>这个环境还没有 Profile</h3>
                <p>Profile 是一套独立的插件集合与配置，推荐先一键初始化</p>
                <div className="stack">
                  <button
                    className="btn primary"
                    onClick={handleInitProfile}
                    disabled={creatingProfile || !selectedEnv}
                    title="用本地 dsh 启动内置 web profile（首次自动创建并初始化）"
                  >
                    ✨ 一键初始化（推荐）
                  </button>
                  <button
                    className="btn"
                    onClick={() => setShowCreateProfile(true)}
                    disabled={creatingProfile || !selectedEnv}
                    title={!selectedEnv ? "先在左栏选择一个 DSH 环境" : "新建空白 profile（含默认 bundle）"}
                  >
                    ＋ 新建空白 Profile
                  </button>
                  <button
                    className="btn"
                    onClick={handleImport}
                    disabled={!selectedEnv}
                    title={!selectedEnv ? "先在左栏选择一个 DSH 环境" : "导入完整 zip 快照或 .dspack 整合包"}
                  >
                    📦 导入整合包 / zip
                  </button>
                </div>
              </div>
            ))}
            {profiles
              .filter((p) => p.name.toLowerCase() !== "desktop")
              .map((p, i) => (
              <div
                key={`${p.name}::${p.profilesDir}`}
                className={`profile-item drag-item ${p.name === selectedProfile ? "active" : ""}${profileReorder.dragCls(i)}`}
                {...profileReorder.bind(i)}
                onClick={() => {
                  setSelectedProfile(p.name);
                  setSelectedProfilesDir(p.profilesDir);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setRowMenu(
                    rowMenu?.name === p.name && rowMenu?.profilesDir === p.profilesDir
                      ? null
                      : { name: p.name, profilesDir: p.profilesDir },
                  );
                }}
                title="右键：重命名 / 备注 / 会话修复"
              >
                {/* 重命名入口：行右上角 hover 浮现的铅笔（desktop 归官方桌面客户端，禁改） */}
                {p.name.toLowerCase() !== "desktop" && (
                  <button
                    className="row-edit-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      openRename(p);
                    }}
                    title={`重命名 profile「${p.name}」`}
                  >
                    <Icon name="edit" />
                  </button>
                )}
                {/* 右键行菜单（重命名 / 备注）：点击页面其他处自动关闭 */}
                {rowMenu?.name === p.name && rowMenu?.profilesDir === p.profilesDir && (
                  <div className="row-menu" onClick={(e) => e.stopPropagation()}>
                    <button
                      className="row-menu-item"
                      onClick={() => {
                        setRowMenu(null);
                        openRename(p);
                      }}
                    >
                      <Icon name="edit" /> 重命名
                    </button>
                    <button
                      className="row-menu-item"
                      onClick={() => {
                        setRowMenu(null);
                        setNoteTarget({ profile: p.name, profilesDir: p.profilesDir });
                      }}
                    >
                      📝 备注 / 适配版本
                    </button>
                    <button
                      className="row-menu-item"
                      onClick={() => {
                        setRowMenu(null);
                        setSessionFixTarget({ profile: p.name, profilesDir: p.profilesDir });
                      }}
                    >
                      <Icon name="broom" /> 会话修复
                    </button>
                  </div>
                )}
                <div className="profile-name">
                  <span className="drag-handle" title="拖动排序">☰</span>
                  {p.name}
                  {p.name.toLowerCase() === "desktop" && (
                    <span
                      className="tag official"
                      style={{ marginLeft: 8, verticalAlign: "middle" }}
                      title="此 Profile 归属于 DeepSeek Harness 官方桌面客户端。支持在桌面端运行中在线热管理（安装、卸载、热启用/禁用免重启）。"
                    >
                      官方桌面
                    </span>
                  )}
                </div>
                {(() => {
                  const n = notes?.[`${p.name}::${p.profilesDir}`];
                  if (!n || (!n.note && !n.hintVersion)) return null;
                  return (
                    <div className="profile-notes">
                      {n.note && <span className="tag note">📝 {n.note}</span>}
                      {n.hintVersion && <span className="tag hint">适配 {n.hintVersion}</span>}
                    </div>
                  );
                })()}
                <div className="profile-meta">
                  {p.pluginCount} 插件 · {p.dataSize > 0 ? formatSize(p.dataSize) : "—"}
                </div>
                <div className="profile-meta dim">更新于 {p.modified}</div>
                <div className="profile-flags">
                  {p.hasPatch && <span className="tag">patch</span>}
                  {p.hasLock && <span className="tag">lock</span>}
                </div>
                <div className="profile-buttons">
                  <button
                    className="btn tiny"
                    onClick={(e) => {
                      e.stopPropagation();
                      api.openPath(p.path).catch((x) => setError(String(x)));
                    }}
                  >
                    <Icon name="folder" /> 打开目录
                  </button>
                  {(() => {
                    // 运行状态按「环境 × profile × 来源目录」精确匹配，同名不同来源互不干扰
                    const rp = runnings.find(
                      (r) =>
                        r.envId === selectedEnv &&
                        r.profile === p.name &&
                        r.profilesDir === p.profilesDir,
                    );
                    return rp ? (
                      <>
                        <span
                          className="run-pill"
                          title={`${rp.adopted ? "已接管（放生找回）" : "运行中"}：PID ${rp.pid}，端口 ${rp.port}`}
                        >
                          ● :{rp.port}
                        </span>
                        <button
                          className="btn tiny danger"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleStop(selectedEnv, p.name, p.profilesDir);
                          }}
                          title={`停止 ${p.name}（PID ${rp.pid}）`}
                        >
                          <Icon name="stop" /> 停止
                        </button>
                      </>
                    ) : p.name.toLowerCase() === "desktop" ? (
                      // 官方桌面 profile：中栏只负责「选中」，启动统一走右栏「▶ 启动官方桌面」
                      <button
                        className="btn tiny"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedProfile(p.name);
                          setSelectedProfilesDir(p.profilesDir);
                        }}
                        title="选中该 profile（启动请用右侧「▶ 启动官方桌面」）"
                      >
                        选中
                      </button>
                    ) : (
                      <button
                        className="btn tiny primary"
                        onClick={(e) => {
                          e.stopPropagation();
                          // 体验优化：点启动同时把该 profile 设为当前选中，
                          // 右侧详情/运行状态/按钮跟着切过来（不必再点一次整行）
                          setSelectedProfile(p.name);
                          setSelectedProfilesDir(p.profilesDir);
                          handleStart(selectedEnv, p.name, p.profilesDir);
                        }}
                        disabled={busy || !envCanStart(selectedEnv)}
                        title={
                          !envCanStart(selectedEnv)
                            ? "该环境未配置 dsh 程序，无法启动"
                            : busy
                            ? "正在执行启动/停止操作"
                            : `启动 ${p.name}（并切换到该 profile）`
                        }
                      >
                        <Icon name="play" /> 启动
                      </button>
                    );
                  })()}
                  <button
                    className="btn tiny"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleExport(p.name, p.profilesDir);
                    }}
                  >
                    <Icon name="export" /> 导出
                  </button>
                  {/* 运行中隐藏删除按钮；官方桌面版 profile（desktop）彻底隐藏删除按钮防止误删核心数据 */}
                  {p.name.toLowerCase() !== "desktop" &&
                    !runnings.find(
                      (r) => r.envId === selectedEnv && r.profile === p.name,
                    ) && (
                    <button
                      className="btn tiny uninstall"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeleteProfile(p);
                      }}
                      title={`删除 profile「${p.name}」（含 node_modules，不可恢复）`}
                    >
                      <Icon name="trash" /> 删除
                    </button>
                  )}
                </div>
              </div>
            ))}
            {!profilesReady && profiles.length > 0 && (
              <div className="empty">正在扫描更多 Profiles…</div>
            )}
          </div>
        </section>
        )}

        {/* 右：详情与操作 */}
        <section className="panel wide">
          {/* 标题区始终显示：DSH版本 + Profile（未选中显示「未选中」占位，不再有「来源」行） */}
          <div className="panel-title">
            <h2>
              DSH版本: <code>{dshVersionLabel}</code>
            </h2>
            <div className="profile-src" title={isDesktopProfile ? "此 Profile 归属于 DeepSeek Harness 官方桌面客户端" : "当前选中的 Profile"}>
              Profile: <code>{activeProfile || "未选中"}</code>
              {isDesktopProfile && (
                <span
                  className="tag official"
                  style={{ marginLeft: 8, verticalAlign: "middle" }}
                  title="此 Profile 归属于 DeepSeek Harness 官方桌面客户端。支持在桌面端运行中在线热管理（安装、卸载、热启用/禁用免重启）。"
                >
                  官方桌面
                </span>
              )}
            </div>
          </div>
          {desktopMissing ? (
            <div className="final-card">
              <div className="fc-title">⬇ 未检测到官方桌面客户端</div>
              <div className="fc-desc">
                本机没有扫描到 DeepSeek Harness 官方桌面端（DeepSeek Harness.exe）。请先下载安装，安装完成后切回本页即可直接管理 desktop 的插件。
              </div>
              <div className="fc-desc">
                点击{" "}
                <a
                  className="ext-link"
                  href={DESKTOP_DOWNLOAD_URL}
                  onClick={(ev) => {
                    ev.preventDefault();
                    api.openUrl(DESKTOP_DOWNLOAD_URL).catch((x) => setError(String(x)));
                  }}
                >
                  {DESKTOP_DOWNLOAD_URL}
                </a>{" "}
                （点击可打开浏览器跳转）去官网下载
              </div>
              <div className="fc-desc">
                如果已安装但不在默认位置（或自动检测被安全软件拦截），可手动添加一个额外的扫描目录：
              </div>
              <div className="fc-actions">
                <button
                  className="btn"
                  onClick={() => void handlePickOfficialDesktopDir()}
                  disabled={busy}
                  title="选择包含 DeepSeek Harness.exe 的安装目录"
                >
                  <Icon name="folder" /> 手动指定安装位置
                </button>
                {officialDesktopStatus?.manualDir && (
                  <button
                    className="btn"
                    onClick={() => void handleClearOfficialDesktopDir()}
                    disabled={busy}
                    title="清除手动扫描目录，仍自动检测其他位置"
                  >
                    清除手动目录
                  </button>
                )}
              </div>
              {officialDesktopStatus?.manualDir && (
                <div className="fc-desc" title={officialDesktopStatus.manualDir}>
                  当前手动目录：{officialDesktopStatus.manualDir}
                </div>
              )}
              <div className="fc-desc">
                手动指定只是额外增加一个扫描目录，不是只扫描这里：仍会自动检测运行进程、注册表和默认安装位置。
              </div>
            </div>
          ) : !canOperateProfile ? (
            <div className="final-card">
              <div className="fc-title">▶ 最后一步：选组合，启动</div>
              <div className="fc-desc">
                {(() => {
                  const hasUsable = usableProfileCount > 0;
                  if (envs.length === 0 && !hasUsable)
                    return profiles.length === 0
                      ? "完成左侧与中间的准备后，在左栏选一个 DSH 环境、中栏选一个 Profile，右侧就会出现「▶ 启动」按钮；启动后点「🌐 打开界面」直达 DSH Web UI。支持多版本 × 多 Profile 任意组合、多实例并行，端口自动分配。"
                      : "检测到官方桌面客户端的 Profile（desktop），它归官方桌面端使用；要在本工具启动 DSH，还需完成左栏两步，并在中栏准备一个自己的 Profile（一键初始化 / 新建 / 导入）。";
                  if (envs.length === 0)
                    return "Profile 已就绪 ✓；还差左栏的运行环境与 DSH 环境，两步完成后选中环境即可「▶ 启动」。";
                  if (!hasUsable)
                    return "在中栏准备一个 Profile（一键初始化 / 新建空白 / 导入整合包）后，右侧就会出现「▶ 启动」按钮；启动后点「🌐 打开界面」直达 DSH Web UI。";
                  return "在左栏与中栏各选一项，即可查看详情并「▶ 启动」；任意「环境 × Profile」组合均可搭配，支持多实例并行。";
                })()}
              </div>
              <div className="prog">
                <span className={`pchip ${runtimeReady ? "done" : "current"}`}>① 运行环境{runtimeReady ? " ✓" : ""}</span>
                <span className={`pchip ${envs.length > 0 ? "done" : runtimeReady ? "current" : ""}`}>② DSH{envs.length > 0 ? " ✓" : ""}</span>
                <span className={`pchip ${usableProfileCount > 0 ? "done" : envs.length > 0 ? "current" : ""}`}>③ Profile{usableProfileCount > 0 ? " ✓" : ""}</span>
                <span className={`pchip ${runtimeReady && envs.length > 0 && usableProfileCount > 0 ? "current" : ""}`}>④ 启动</span>
              </div>
            </div>
          ) : (
            <>
              {/* 启动控制：普通 Web profile 多实例（官方桌面端控制在左栏） */}
              {!isDesktopProfile && (
                <div className="control-card">
                  <div className="card-row">
                    <label className="check-row" title="开启后从 3080 起自动分配空闲端口，多实例互不冲突">
                      <input
                        type="checkbox"
                        checked={autoPort}
                        onChange={(e) => setAutoPort(e.target.checked)}
                      />
                      自动分配端口
                    </label>
                    {!autoPort && (
                      <>
                        <label>端口</label>
                        <input
                          type="number"
                          value={port}
                          min={1}
                          max={65535}
                          onChange={(e) => setPort(Number(e.target.value))}
                        />
                      </>
                    )}
                    <div className="status-pill">
                      {curRun ? (
                        <span
                          className="pill running"
                          title={curRun.adopted ? "本软件启动后放生/遗留的实例，重启软件后已自动接管" : undefined}
                        >
                          ● 运行中{curRun.adopted ? "（认领）" : ""} PID {curRun.pid} · 端口 {curRun.port}
                        </span>
                      ) : (
                        <span className="pill stopped">○ 已停止</span>
                      )}
                    </div>
                  </div>
                  <div className="card-row actions">
                    {curRun ? (
                      <button
                        className="btn warn"
                        onClick={handleRestart}
                        disabled={busy}
                        title={`停止并重启 ${selectedProfile}`}
                      >
                        <Icon name="refresh" /> 重启 DSH
                      </button>
                    ) : (
                      <button
                        className="btn primary"
                        onClick={() => handleStart(selectedEnv, selectedProfile, selectedProfilesDir)}
                        disabled={busy || !selectedProfile || !selectedEnvObj?.runCommand}
                        title={selectedEnvObj && !selectedEnvObj.runCommand ? "该环境未配置 dsh 程序，无法启动" : ""}
                      >
                        <Icon name="play" /> 启动 DSH
                      </button>
                    )}
                    <button
                      className="btn danger"
                      onClick={() => {
                        // 初始化中的 web：结束初始化与普通停止都走停进程
                        if (initRunning && selectedProfile === "web") {
                          void handleStopInit();
                        } else {
                          void handleStop();
                        }
                      }}
                      disabled={busy || (!curRun && !initRunning)}
                      title={initRunning ? "停止初始化进程" : "停止当前 DSH"}
                    >
                      <Icon name="stop" /> 停止
                    </button>
                    {curRun && (
                      <>
                        <button
                          className="btn"
                          title="打开 DSH web 界面（优先 token 地址，否则自动登录）"
                          onClick={() => {
                            setInfo("正在打开界面…");
                            api
                              .openDshWeb(curRun.envId, curRun.profile, curRun.profilesDir, browserExe)
                              .then((msg) => setInfo(msg))
                              .catch((e) => setError(String(e)));
                          }}
                        >
                          <Icon name="globe" /> 打开界面
                        </button>
                        <BrowserPick browsers={browsers} value={browserExe} onChange={setBrowserExe} />
                      </>
                    )}
                  </div>
                  <div className="run-hint">
                    {runnings.length === 0
                      ? "当前无运行实例。多个 DSH 可同时运行：不同版本 × 不同 profile 各自独立进程与端口。"
                      : `正在运行 ${runnings.length} 个实例：${runnings
                          .map((r) => `${r.profile}@${r.port}`)
                          .join("、")}`}
                  </div>
                </div>
              )}

              {/* 文件入口 */}
              <div className="control-card">
                <div className={`card-title foldable${foldFs ? " collapsed" : ""}`} onClick={toggleFoldFs} title="点击折叠/展开">
                  <span>文件系统快捷入口</span>
                  <span className="chevron">▾</span>
                </div>
                <div className={`fold-body${foldFs ? " collapsed" : ""}`}>
                  <div className="fold-inner">
                    <div className="file-buttons">
                      {fileButtons.map((b) => (
                        <button
                          key={b.label}
                          className="btn"
                          onClick={() => api.openPath(b.path!).catch((x) => setError(String(x)))}
                        >
                          <Icon name="folder" /> {b.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              {/* M4 健康与维护 */}
              <div className="control-card">
                <div className={`card-title foldable${foldHealth ? " collapsed" : ""}`} onClick={toggleFoldHealth} title="点击折叠/展开">
                  <span>健康与维护</span>
                  <span className="chevron">▾</span>
                </div>
                <div className={`fold-body${foldHealth ? " collapsed" : ""}`}>
                  <div className="fold-inner">
                <div className="card-row actions">
                  <button className="btn tiny" onClick={handleCheckDeps} disabled={checkingDeps || (!selectedEnvObj?.runCommand && !isDesktopProfile) || !activeProfile}>
                    {checkingDeps ? "检查中..." : <><Icon name="refresh" /> 依赖检查</>}
                  </button>
                  <button
                    className="btn tiny"
                    onClick={handleFixDeps}
                    disabled={fixingDeps || (!selectedEnvObj?.runCommand && !isDesktopProfile) || !deps?.some((d) => !d.installed)}
                    title={deps?.some((d) => !d.installed) ? "运行 pnpm install 补齐缺失依赖" : "先做依赖检查，有缺失时可用"}
                  >
                    {fixingDeps ? "修复中..." : <><Icon name="gear" /> 修复依赖</>}
                  </button>
                  <button className="btn tiny" onClick={handleScanJunk} disabled={scanningJunk || !activeProfile}>
                    {scanningJunk ? "扫描中..." : <><Icon name="broom" /> 扫描残留</>}
                  </button>
                  <button
                    className="btn tiny"
                    onClick={() => setConfirmCleanJunk(true)}
                    disabled={cleaningJunk || !junk || junk.length === 0}
                    title="清理扫描到的全部残留缓存（二次确认）"
                  >
                    {cleaningJunk ? "清理中..." : <><Icon name="trash" /> 清理残留</>}
                  </button>
                  <button
                    className="btn tiny"
                    onClick={() => setSessionFixTarget({ profile: activeProfile, profilesDir: activeProfileDir })}
                    disabled={!activeProfile}
                    title="扫描并修复被高版本 DSH 写坏的会话（未知事件补 ignorable，自动备份可回滚）"
                  >
                    <><Icon name="broom" /> 会话修复</>
                  </button>
                </div>
                {deps && (
                  <div className="dep-list">
                    <div className="dep-summary">
                      依赖：{deps.filter((d) => d.installed).length}/{deps.length} 已安装
                      {deps.some((d) => !d.installed) && <span className="ver-err"> 有缺失，可用「修复依赖」</span>}
                    </div>
                    {deps.some((d) => !d.installed) && (
                      <div className="dep-missing">
                        {deps.filter((d) => !d.installed).map((d) => (
                          <div key={d.name} className="dep-row bad">
                            <span className="dep-name">{d.name}</span>
                            <span className="dep-req">{d.declared}</span>
                            <span className="dep-state">缺失</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {junk && (
                  <div className="junk-box">
                    {junk.length === 0 ? (
                      <div className="junk-none">无残留缓存</div>
                    ) : (
                      <>
                        <div className="junk-list">
                          {junk.map((j) => (
                            <div key={j.name} className="junk-row">
                              <span className="junk-name">{j.name}</span>
                              <span className="junk-size">{formatSize(j.size)}</span>
                            </div>
                          ))}
                        </div>
                        {!cleaningJunk && (
                          <div className="junk-hint">点击「清理残留」将删除以上 {junk.length} 项缓存（不影响插件与配置）</div>
                        )}
                      </>
                    )}
                  </div>
                )}
                  </div>
                </div>
              </div>

              {/* 插件列表 */}
              <div className="control-card grow">
                <div className="scope-tabs" role="tablist" aria-label="插件管理范围（第三方 ↔ 官方自带）">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={pluginScope === "third"}
                    className={`scope-tab ${pluginScope === "third" ? "active" : ""}`}
                    onClick={() => switchPluginScope("third")}
                    title="管理当前 Profile 下自行安装的第三方插件"
                  >
                    <Icon name="package" size={13} />
                    <span>已安装插件</span>
                    <span className="scope-count">{plugins.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={pluginScope === "official"}
                    className={`scope-tab ${pluginScope === "official" ? "active" : ""}`}
                    onClick={() => switchPluginScope("official")}
                    title="管理 DSH 官方自带组合包与插件"
                  >
                    <Icon name="gear" size={13} />
                    <span>官方插件</span>
                    <span className="scope-count">{officialPlugins.filter((p) => p.kind === "bundle").length}</span>
                  </button>
                </div>
                <div className="plugin-scope-toolbar">
                  <div className="plugin-scope-info">
                    {pluginScope === "official" ? (
                      <span className="official-scope-note">
                        {`DSH 自带组合包（共 ${officialPlugins.filter((p) => p.kind === "bundle").length} 个 / ${officialPlugins.filter((p) => p.kind === "row").length} 行）`}
                      </span>
                    ) : (
                      <span className="scope-hint">以下为当前 Profile 自行安装的第三方插件</span>
                    )}
                    <button
                      className={`btn tiny ghost btn-icon-refresh ${refreshingPlugins ? "spinning" : ""}`}
                      onClick={handleRefreshPlugins}
                      disabled={refreshingPlugins || officialLoading || !canOperateProfile}
                      title="刷新插件列表与状态"
                      aria-label="刷新插件列表"
                    >
                      <Icon name="refresh" size={12} />
                    </button>
                  </div>
                  {pluginScope === "third" && (
                  <div className="title-actions">
                    <button
                      className="btn tiny"
                      onClick={() => setShowComplement(true)}
                      disabled={!canOperateProfile}
                      title="从已有 profile / 在线整合包 / 本地整合包补齐缺失插件（同名不同版本不处理）"
                    >
                      ⧉ 插件补全
                    </button>
                    <button
                      className="btn tiny"
                      onClick={handleCheckUpdates}
                      disabled={checkingUpdates || (!selectedEnvObj?.runCommand && !isDesktopProfile) || plugins.length === 0}
                      title="并行查询 npm，检查各插件是否有新版本"
                    >
                      {checkingUpdates ? "检查中..." : <><Icon name="refresh" /> 检查更新</>}
                    </button>
                    <button
                      className="btn tiny"
                      onClick={() => {
                        setInstallTab("local");
                        setShowInstall(true);
                      }}
                      disabled={!selectedEnvObj?.runCommand && !isDesktopProfile}
                      title={selectedEnvObj && !selectedEnvObj.runCommand && !isDesktopProfile ? "该环境未配置 dsh 程序" : "从本地文件夹或 tgz 导入插件"}
                    >
                      <Icon name="plus" /> 本地导入
                    </button>
                    <button
                      className="btn tiny"
                      onClick={() => {
                        setInstallTab("market");
                        setShowInstall(true);
                      }}
                      disabled={!selectedEnvObj?.runCommand && !isDesktopProfile}
                      title={selectedEnvObj && !selectedEnvObj.runCommand && !isDesktopProfile ? "该环境未配置 dsh 程序" : "在线安装插件（市场/npm/自定义源）"}
                    >
                      <Icon name="plus" /> 安装插件
                    </button>
                  </div>
                  )}
                </div>
                {pluginScope === "official" ? (
                  <OfficialPluginList
                    items={officialPlugins}
                    loading={officialLoading}
                    error={officialError}
                    query={pluginQuery}
                    onQuery={setPluginQuery}
                    busy={busy}
                    onToggleRow={handleToggleOfficial}
                    onToggleBundle={handleToggleOfficialBundle}
                  />
                ) : plugins.length === 0 ? (
                  pluginsLoading ? (
                    <div className="skeleton-list" aria-label="正在加载插件">
                      <div className="skeleton-row" />
                      <div className="skeleton-row" />
                      <div className="skeleton-row" />
                    </div>
                  ) : (
                    <div className="empty">暂无插件</div>
                  )
                ) : (
                  <>
                    <input
                      className="plugin-search"
                      type="search"
                      placeholder="搜索插件（名称 / 版本）..."
                      value={pluginQuery}
                      onChange={(e) => setPluginQuery(e.target.value)}
                      disabled={busy}
                    />
                    {(() => {
                      const q = pluginQuery.trim().toLowerCase();
                      const filtered = q
                        ? plugins.filter(
                            (p) =>
                              p.name.toLowerCase().includes(q) ||
                              p.spec.toLowerCase().includes(q)
                          )
                        : plugins;
                      if (filtered.length === 0) {
                        return <div className="empty">没有匹配「{pluginQuery}」的插件</div>;
                      }
                      return (
                  <div className="plugin-table">
                    {filtered.map((p) => {
                      const up = updates?.find((u) => u.name === p.name);
                      const updatable = up?.updatable && up.latest;
                      return (
                        <div className={`plugin-row ${p.isDisabled ? "disabled" : ""}`} key={p.name}>
                          <div className="plugin-main">
                            <div className="plugin-name">
                              {p.name}
                              {p.isBundle && <span className="tag bundle">bundle</span>}
                              {p.isDisabled && <span className="tag off">已停用</span>}
                              {p.filesMissing && (
                                <span
                                  className="tag off"
                                  title="package.json 或 dsh.profile.bundles 中有记录，但 node_modules 中找不到实际包文件"
                                >
                                  文件缺失
                                </span>
                              )}
                            </div>
                            <div className="plugin-spec">
                              {p.spec}
                              {up && (
                                <span className="ver-info">
                                  {up.error ? (
                                    <span className="ver-err">更新查询失败</span>
                                  ) : updatable ? (
                                    <span className="ver-new">
                                      新版 {up.latest}
                                    </span>
                                  ) : up.latest ? (
                                    <span className="ver-ok">已是最新</span>
                                  ) : null}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="plugin-actions">
                            {updatable && (
                              <button
                                className="btn tiny primary"
                                onClick={() => handleUpdatePlugin(p, up.latest)}
                                disabled={busy || updatingName !== null}
                                title={`更新到 ${up.latest}`}
                              >
                                {updatingName === p.name ? "更新中..." : "更新"}
                              </button>
                            )}
                            <button
                              className="btn tiny uninstall"
                              onClick={() => setConfirmUninstall(p)}
                              disabled={busy}
                              title="卸载该插件"
                            >
                              卸载
                            </button>
                            {/* 拉杆开关 */}
                            <button
                              className={`switch ${p.isDisabled ? "" : "on"}`}
                              role="switch"
                              aria-checked={!p.isDisabled}
                              onClick={() => handleTogglePlugin(p, p.isDisabled)}
                              disabled={busy}
                              title={p.isDisabled ? "启用插件" : "停用插件"}
                            >
                              <span className="switch-knob" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                      );
                    })()}
                    </>
                )}
              </div>
            </>
          )}
        </section>
      </main>

      {/* 板块帮助弹窗 */}
      {helpTopic && (
        <div className="modal-mask" onClick={() => setHelpTopic(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{helpTopic === "envs" ? "DSH 环境（左栏）使用说明" : "Profiles（中栏）使用说明"}</h3>
            {helpTopic === "envs" ? (
              <div className="scan-help-body">
                <div className="card-title">这是什么？</div>
                <ul>
                  <li>左栏每一项 = 你电脑上的一个 <strong>DSH 程序本体</strong>（可执行文件），决定"用哪个 DSH 来运行"。</li>
                  <li>一个环境对应一个 dsh 版本/安装；可同时存在多个版本（如 0.1.0-rc.7 全局版、0.1.7-rc.2-mc 本地版）。</li>
                </ul>
                <div className="card-title">怎么添加环境？</div>
                <ul>
                  <li><strong>下载DSH</strong>：从镜像下载任意版本到指定目录，自动添加为环境。</li>
                  <li><strong>扫本体</strong>：选择可能包含 dsh 的目录，应用向下递归 3 层自动探测（识别 <code>dsh.cmd</code> / <code>bin.js</code> 并读取版本）。
                    例如：全局 npm 目录 <code>…\AppData\Roaming\npm</code>、DSH Desktop 的 <code>…\.dsh-win\versions\…</code>、或你下载 dsh 的文件夹。</li>
                  <li>全局安装的 dsh CLI 通常已自动识别，无需手动添加。</li>
                </ul>
                <div className="card-title">怎么用？</div>
                <ul>
                  <li>选中一个环境 + 在中栏选中任意 profile → 点击「启动」＝ 用该 DSH 加载该 profile。</li>
                  <li>任意环境 × 任意 profile 可自由组合；切换环境不影响 profile 列表。</li>
                  <li>可同时运行多个实例：不同环境 × 不同 profile 各自独立进程、独立端口（从 3080 起自动分配），每行可单独停止/重启。</li>
                  <li>每行「移除」按钮：会删除磁盘上对应的 DSH 版本目录（仅限受管下载目录内、带版本标识与安装特征的目录，四重校验防误删）；全局 CLI 等非受管环境只移出列表。</li>
                </ul>
              </div>
            ) : (
              <div className="scan-help-body">
                <div className="card-title">这是什么？</div>
                <ul>
                  <li>每个 profile = 一套独立的插件集合与配置（<code>package.json</code> + <code>cordis.patch.yml</code>），相当于 DSH 的"配置档"。</li>
                  <li>所有 profile 统一堆放在列表中，<strong>不绑定任何 DSH 版本</strong>——切换环境不会影响 profile。</li>
                  <li>列表自动合并：默认 <code>~/.dsh/profiles</code> + 你通过「扫Profile」添加的目录（如 DSH Desktop 的 <code>.dsh-packs</code> 目录），每个 profile 标注自己的来源目录。</li>
                </ul>
                <div className="card-title">常见操作</div>
                <ul>
                  <li><strong>新建</strong>：新建空白 profile（含默认 base + web-app bundle，可直接启动）。</li>
                  <li><strong>扫Profile</strong>：选择本地 DSH_HOME 或 profiles 目录，把里面的 profile 加入列表。</li>
                  <li><strong>导入 / 导出</strong>：把 profile 打包成 zip 迁移到其他电脑（可排除 node_modules 减小体积；重名自动改名）。</li>
                  <li>每行：打开目录 / 启动 / 导出 / 删除。</li>
                  <li>选中 profile 后，右侧可安装/管理插件（市场、npm 搜索、自定义源、本地文件夹/tgz）。</li>
                </ul>
                <div className="card-title">与 DSH 的组合</div>
                <ul>
                  <li>启动时自动把该 profile 的来源目录注入 <code>DSH_HOME</code>，任意 DSH 版本都能加载任意来源的 profile。</li>
                  <li>同名的不同来源 profile 会被区分对待，可同时运行。</li>
                </ul>
              </div>
            )}
            <div className="modal-actions">
              <button className="btn primary" onClick={() => setHelpTopic(null)}>知道了</button>
            </div>
          </div>
        </div>
      )}

      {/* 在线安装对话框 */}
      {showInstall && selectedEnvObj && activeProfile && (
        <InstallDialog
          env={selectedEnvObj}
          profile={activeProfile}
          profilesDir={profileDirOf(activeProfile, activeProfileDir)}
          initialTab={installTab}
          onClose={() => setShowInstall(false)}
          onInstalled={() => {
            api.listPlugins(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir)).then(setPlugins).catch(() => {});
          }}
        />
      )}

      {/* 插件补全对话框 */}
      {showComplement && selectedEnvObj && activeProfile && (
        <ComplementDialog
          env={selectedEnvObj}
          profile={activeProfile}
          profilesDir={profileDirOf(activeProfile, activeProfileDir)}
          profiles={profiles}
          currentPlugins={plugins.map((p) => p.name)}
          onClose={() => setShowComplement(false)}
          onDone={() => {
            api.listPlugins(envArg, activeProfile, profileDirOf(activeProfile, activeProfileDir)).then(setPlugins).catch(() => {});
          }}
        />
      )}

      {/* 设置弹窗 */}
      {showSettings && (
        <SettingsDialog
          onClose={() => setShowSettings(false)}
          onSaved={() => {
            setShowSettings(false);
            setInfo("设置已保存");
          }}
          theme={theme}
          onThemeChange={setTheme}
        />
      )}

      {/* DSH 下载弹窗 */}
      {showDshDownload && (
        <DshDownloadDialog
          onClose={() => setShowDshDownload(false)}
          onInstalled={() => loadEnvs()}
        />
      )}

      {/* 清理残留确认弹窗 */}
      {confirmCleanJunk && junk && (
        <div className="modal-mask" onClick={() => setConfirmCleanJunk(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>清理残留缓存？</h3>
            <p className="modal-hint">
              将删除 {junk.length} 项缓存目录，共{" "}
              {formatSize(junk.reduce((s, j) => s + j.size, 0))}（
              {junk.map((j) => j.name).join("、")}）。不影响已安装插件与配置。
            </p>
            <div className="modal-actions">
              <button className="btn" onClick={() => setConfirmCleanJunk(false)} disabled={cleaningJunk}>
                取消
              </button>
              <button className="btn danger" onClick={() => { setConfirmCleanJunk(false); handleCleanJunk(); }} disabled={cleaningJunk}>
                {cleaningJunk ? "清理中..." : "确认清理"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 新建 profile 弹窗 */}
      {showCreateProfile && (
        <div className="modal-mask" onClick={() => setShowCreateProfile(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>新建 Profile</h3>
            <p className="modal-hint">
              将创建空白 profile（默认含 <code>@deepseek-ai/dsh-base</code> 与{" "}
              <code>@deepseek-ai/dsh-web-app</code> bundle，可直接启动或安装插件）。
            </p>
            <CreateProfileForm
              busy={creatingProfile}
              defaultDir={createDefaultDir}
              onCancel={() => setShowCreateProfile(false)}
              onCreate={handleCreateProfile}
            />
          </div>
        </div>
      )}

      {/* 删除 profile 确认弹窗 */}
      {orphanPrompt && (
        <div className="modal-mask" onClick={() => setOrphanPrompt(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>发现 {orphanPrompt.list.length} 个残留的 node 进程</h3>
            <p className="modal-hint">
              与「{orphanPrompt.profile}」同 bin.js 同 profile 精确匹配，且不在运行列表中
              （可能是上次未正常退出、或浏览器重试导致重复启动）。请选择处理方式：
            </p>
            <ul className="modal-hint" style={{ margin: "8px 0", paddingLeft: 18 }}>
              {orphanPrompt.list.map((o) => (
                <li key={o.pid}>
                  PID {o.pid}
                  {o.port ? ` · 端口 ${o.port}` : ""} —{" "}
                  <code style={{ fontSize: 11, wordBreak: "break-all" }}>{o.cmdline.slice(0, 110)}</code>
                </li>
              ))}
            </ul>
            <div className="modal-actions">
              <button className="btn" onClick={() => setOrphanPrompt(null)} disabled={busy}>
                取消启动
              </button>
              <button className="btn" onClick={() => startWithOrphanChoice(false)} disabled={busy}>
                直接启动（不清理）
              </button>
              <button className="btn primary" onClick={() => startWithOrphanChoice(true)} disabled={busy}>
                清理并启动
              </button>
            </div>
          </div>
        </div>
      )}
      {confirmDeleteProfile && (
        <div className="modal-mask" onClick={() => setConfirmDeleteProfile(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>删除 profile「{confirmDeleteProfile.name}」？</h3>
            <p className="modal-hint">
                  将删除整个目录（含 node_modules，
                  {confirmDeleteProfile.dataSize > 0 ? formatSize(confirmDeleteProfile.dataSize) : "体积未知"}
                  ），
              该操作<strong>不可恢复</strong>。如需保留可先用「导出」备份。
            </p>
            <div className="modal-actions">
              <button className="btn" onClick={() => setConfirmDeleteProfile(null)} disabled={deletingProfile}>
                取消
              </button>
              <button className="btn danger" onClick={doDeleteProfile} disabled={deletingProfile}>
                {deletingProfile ? "删除中..." : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 官方桌面端版本回退弹窗 */}
      {showRollback && (
        <div className="modal-mask" onClick={() => !rollbackBusy && setShowRollback(false)}>
          <div className="modal rollback-modal" onClick={(e) => e.stopPropagation()}>
            <h3>回退官方桌面端版本</h3>
            <p className="modal-hint">
              当前版本{" "}
              <b>{officialDesktopStatus?.version ? `v${officialDesktopStatus.version}` : "未知"}</b>
              。回退会停止官方桌面端，并用官方安装包覆盖程序目录，
              <b>不会修改 desktop Profile 及相关数据</b>；旧版本自带的组合包与插件以该版本为准。
            </p>
            {rollbackLoading ? (
              <div className="empty">正在读取可回退版本…</div>
            ) : rollbackVersions.length === 0 && !rollbackError ? (
              <div className="empty">没有可回退的旧版本</div>
            ) : (
              <div className="rollback-list" role="radiogroup" aria-label="可回退版本">
                {rollbackVersions.map((v) => (
                  <label
                    key={v.version}
                    className={`rollback-option ${rollbackTarget === v.version ? "active" : ""}`}
                  >
                    <input
                      type="radio"
                      name="rollback-version"
                      checked={rollbackTarget === v.version}
                      onChange={() => setRollbackTarget(v.version)}
                      disabled={rollbackBusy}
                    />
                    <span className="rollback-ver">v{v.version}</span>
                    <span className={`tag ${v.cached ? "ok" : "note"}`}>
                      {v.cached
                        ? "本地已缓存"
                        : `需下载${v.size ? ` · 约 ${Math.round(v.size / 1_048_576)} MB` : ""}`}
                    </span>
                  </label>
                ))}
              </div>
            )}
            {rollbackError && <div className="modal-err">{rollbackError}</div>}
            {rollbackBusy && (
              <div className="rollback-progress">
                <div className="rollback-progress-text">
                  {rollbackProgress?.message || "正在准备回退…"}
                </div>
                {typeof rollbackProgress?.percent === "number" && (
                  <div className="rollback-bar">
                    <span
                      style={{
                        width: `${Math.min(100, Math.max(0, rollbackProgress.percent))}%`,
                      }}
                    />
                  </div>
                )}
              </div>
            )}
            <div className="modal-actions">
              <button
                className="btn"
                onClick={() => setShowRollback(false)}
                disabled={rollbackBusy}
              >
                取消
              </button>
              <button
                className="btn primary"
                onClick={() => void doRollbackOfficialDesktop()}
                disabled={rollbackBusy || rollbackLoading || !rollbackTarget}
              >
                {rollbackBusy
                  ? "回退中…"
                  : rollbackTarget
                    ? `确认回退到 v${rollbackTarget}`
                    : "确认回退"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 卸载确认弹窗 */}
      {confirmUninstall && (
        <div className="modal-mask" onClick={() => setConfirmUninstall(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>卸载插件「{confirmUninstall.name}」？</h3>
            <p className="modal-hint">
              将从当前 Profile 移除该依赖（含 node_modules 中的包）。
              {confirmUninstall.isDisabled && " 该插件当前处于停用状态，卸载后如需恢复需重新安装。"}
            </p>
            <div className="modal-actions">
              <button className="btn" onClick={() => setConfirmUninstall(null)} disabled={busy}>
                取消
              </button>
              <button className="btn danger" onClick={doUninstall} disabled={busy}>
                {busy ? "卸载中..." : "确认卸载"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 启用「未启用组合包」里的插件：需先整包开启，确认后一次完成 */}
      {confirmOfficialNeedBundle && (
        <div className="modal-mask" onClick={() => !busy && setConfirmOfficialNeedBundle(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>启用官方插件「{confirmOfficialNeedBundle.id}」？</h3>
            <p className="modal-hint">
              该插件属于尚未启用的组合包 <code>{confirmOfficialNeedBundle.bundle}</code>。
              启用它会先开启整个组合包，包内其他插件也会按默认状态一起加载。
            </p>
            <div className="modal-actions">
              <button
                className="btn"
                onClick={() => setConfirmOfficialNeedBundle(null)}
                disabled={busy}
              >
                取消
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  const op = confirmOfficialNeedBundle;
                  setConfirmOfficialNeedBundle(null);
                  void applyOfficialToggle(op, true);
                }}
                disabled={busy}
              >
                确认启用
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 停用官方插件确认（写 user patch，可能影响 DSH 启动） */}
      {confirmOfficialOff && (
        <div className="modal-mask" onClick={() => !busy && setConfirmOfficialOff(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>停用官方插件「{confirmOfficialOff.id}」？</h3>
            <p className="modal-hint">
              该插件来自 DSH 自带组合包 <code>{confirmOfficialOff.bundle}</code>。
              停用只会在当前 Profile 的 <code>cordis.patch.yml</code> 写入一条 disabled 覆盖，
              不改动 DSH 本体；若它是核心插件（会话、模型、工具等），DSH 可能无法启动，
              可随时回到「官方插件」视图重新启用。
            </p>
            <div className="modal-actions">
              <button className="btn" onClick={() => setConfirmOfficialOff(null)} disabled={busy}>
                取消
              </button>
              <button
                className="btn danger"
                onClick={() => {
                  const op = confirmOfficialOff;
                  setConfirmOfficialOff(null);
                  void applyOfficialToggle(op, false);
                }}
                disabled={busy}
              >
                确认停用
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 停用官方组合包确认（整包停止加载） */}
      {confirmOfficialBundleOff && (
        <div className="modal-mask" onClick={() => !busy && setConfirmOfficialBundleOff(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>
              {confirmOfficialBundleOff.filesMissing
                ? `移除缺失组合包「${confirmOfficialBundleOff.name}」的残留条目？`
                : `停用官方组合包「${confirmOfficialBundleOff.name}」？`}
            </h3>
            {confirmOfficialBundleOff.filesMissing ? (
              <p className="modal-hint">
                该组合包在 <code>dsh.profile.bundles</code> 中有记录，但本机找不到它的文件
                （可能已被删除，或当前 DSH 版本已不再包含）。
                确认后会从启用清单移除该残留条目，不改动其他文件。
              </p>
            ) : (
              <p className="modal-hint">
                将从当前 Profile 的 <code>dsh.profile.bundles</code> 移除
                <code>{confirmOfficialBundleOff.bundle}</code>，其下所有插件行都会停止加载。
                不改动 DSH 本体与已安装依赖，可随时回到「官方插件」视图重新启用。
              </p>
            )}
            <div className="modal-actions">
              <button
                className="btn"
                onClick={() => setConfirmOfficialBundleOff(null)}
                disabled={busy}
              >
                取消
              </button>
              <button
                className="btn danger"
                onClick={() => {
                  const b = confirmOfficialBundleOff;
                  setConfirmOfficialBundleOff(null);
                  void applyOfficialBundleToggle(b, false);
                }}
                disabled={busy}
              >
                {confirmOfficialBundleOff.filesMissing ? "确认移除" : "确认停用"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 导出确认弹窗 */}
      {exportTarget && (
        <div className="modal-mask" onClick={() => exporting === null && setExportTarget(null)}>
        <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 760 }}>
          <h3>导出 Profile「{exportTarget.profile}」</h3>
            {/* 长任务进度：导出/打包/克隆期间给明确反馈（不确定进度 → 滚动条 + 已运行秒数） */}
            {exporting !== null && (
              <div className="install-progress">
                <div className="bar">
                  <div className="bar-fill indeterminate" />
                </div>
                <div className="bar-text">
                  {exporting === "zip"
                    ? "正在打包 profile zip"
                    : exporting === "pack"
                    ? "正在打包整合包"
                    : "正在复制 profile（含 node_modules）"}
                  …已运行 {exportElapsed}s，请勿关闭窗口
                </div>
              </div>
            )}
            <ExportOptions
              profile={exportTarget.profile}
              nmSize={exportTarget.nmSize}
              versions={Array.from(new Set(envs.map((e) => e.version).filter((v) => v && v !== "—")))}
              onConfirmZip={(exclude) => doExport(exclude)}
              onConfirmPack={(name, version, displayName, dshHint) =>
                doExportPack(name, version, displayName, dshHint)
              }
              onClone={doClone}
              onCancel={() => setExportTarget(null)}
              busy={busy || exporting !== null}
            />
          </div>
        </div>
      )}

      {/* 关闭软件时仍有 DSH 在运行 → 三选一 */}
      {closeCheck !== null && (
        <div className="modal-mask">
          <div className="modal">
            <h3>仍有 DSH 在运行</h3>
            <p className="modal-hint">
              当前有 <b>{closeCheck}</b> 个 DSH 实例正在后台运行。关闭软件前请选择：
            </p>
            <div className="modal-actions" style={{ flexDirection: "column", alignItems: "stretch" }}>
              <button className="btn primary" disabled={closingAll} onClick={() => closeAppChoice("stop-all")}>
                {closingAll ? "正在关闭全部 DSH..." : "关闭所有 DSH 并退出"}
              </button>
              <button className="btn" disabled={closingAll} onClick={() => closeAppChoice("release")}>
                放生 DSH（软件退出，DSH 继续运行）
              </button>
              <button className="btn" disabled={closingAll} onClick={() => closeAppChoice("cancel")}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 移除 DSH 环境二次确认 */}
      {confirmRemoveEnv && (
        <div className="modal-mask" onClick={() => setConfirmRemoveEnv(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{confirmRemoveEnv.isManual ? "移除 DSH 环境" : "移除扫描目录"}</h3>
            <p className="modal-hint">
              {confirmRemoveEnv.isManual ? (
                <>
                  将从磁盘删除该 DSH 版本目录：
                  <br />
                  <b>{confirmRemoveEnv.env.name}</b>（dsh {confirmRemoveEnv.env.version}）
                  <br />
                  程序: {binDir(confirmRemoveEnv.env.binPath ?? "")}
                  <br />
                  <br />
                  仅删除受管下载目录内带版本标识的目录（如 C:\dsh-versions\dsh-
                  {confirmRemoveEnv.env.version}），其他文件不受影响。此操作不可恢复。
                </>
              ) : (
                <>将移出该 profile 扫描目录（磁盘文件不受影响）。</>
              )}
            </p>
            <div className="modal-actions">
              <button className="btn" onClick={() => setConfirmRemoveEnv(null)}>取消</button>
              <button
                className="btn danger"
                onClick={() => {
                  const { env, isManual } = confirmRemoveEnv;
                  setConfirmRemoveEnv(null);
                  const act = isManual ? api.removeManualEnv(env.id) : api.removeScanDir(env.id);
                  act.then((msg) => {
                    loadEnvs();
                    if (typeof msg === "string" && msg) setError(msg);
                  }).catch((x) => setError(String(x)));
                }}
              >
                确认移除
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 导入对话框（完整 zip / 整合包） */}
      {showImportDialog && envArg && (
        <ImportDialog
          envId={envArg}
          envName={selectedEnvObj?.name ?? ""}
          profilesDir={profileDirOf(activeProfile, activeProfileDir)}
          onClose={() => setShowImportDialog(false)}
          onImported={refreshAfterImport}
          setGlobalError={(m) => setError(m)}
          setGlobalInfo={(m) => setInfo(m)}
        />
      )}

      {/* 备注对话框（右键 profile） */}
      {/* 会话版本兼容修复（右键 profile → 会话修复） */}
      {sessionFixTarget && envArg && (
        <SessionFixDialog
          envId={envArg}
          envVersion={selectedEnvObj?.version ?? ""}
          profile={sessionFixTarget.profile}
          onClose={() => setSessionFixTarget(null)}
          setGlobalInfo={setInfo}
        />
      )}
      {/* 启动自动检查出的新版本提醒（本次运行最多一次） */}
      {startupUpdate && (
        <StartupUpdateModal info={startupUpdate} onClose={() => setStartupUpdate(null)} />
      )}
      {/* 重命名对话框（右键菜单 / 行内 ✏ 打开） */}
      {renameTarget && (
        <RenameDialog
          name={renameTarget.name}
          profilesDir={renameTarget.profilesDir}
          existingNames={profiles
            .filter((x) => x.profilesDir === renameTarget.profilesDir)
            .map((x) => x.name)}
          onClose={() => setRenameTarget(null)}
          onConfirm={doRename}
        />
      )}

      {noteTarget && (
        <NoteDialog
          profile={noteTarget.profile}
          profilesDir={noteTarget.profilesDir}
          versions={Array.from(new Set(envs.map((e) => e.version).filter((v) => v && v !== "—")))}
          initial={notes?.[`${noteTarget.profile}::${noteTarget.profilesDir}`]}
          onClose={() => setNoteTarget(null)}
          onSaved={(note) => {
            setNotes((prev) => {
              const key = `${noteTarget.profile}::${noteTarget.profilesDir}`;
              const next = { ...prev };
              if (!note.note.trim() && !note.hintVersion.trim()) {
                delete next[key];
              } else {
                next[key] = note;
              }
              return next;
            });
            setNoteTarget(null);
          }}
        />
      )}
    </div>
  );
}

/** 导出选项：完整 zip / 整合包 .dspack */
function ExportOptions({
  profile,
  nmSize,
  versions,
  onConfirmZip,
  onConfirmPack,
  onClone,
  onCancel,
  busy,
}: {
  profile: string;
  nmSize: number | null;
  versions: string[];
  onConfirmZip: (exclude: boolean) => void;
  onConfirmPack: (name: string, version: string, displayName: string, dshHint: string) => void;
  onClone: () => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [mode, setMode] = useState<"zip" | "pack" | "clone">("zip");
  // 体积未知（还在后台算）时默认勾上「排除 node_modules」——大包占多数，先给安全默认；
  // 算出来之后若其实很小，且用户没手动改过，再自动取消勾选。
  const [exclude, setExclude] = useState(nmSize === null ? true : nmSize > 20 * 1024 * 1024);
  const excludeTouched = useRef(false);
  const excludeAutoDone = useRef(nmSize !== null);
  useEffect(() => {
    if (nmSize === null || excludeAutoDone.current) return;
    excludeAutoDone.current = true;
    if (!excludeTouched.current) setExclude(nmSize > 20 * 1024 * 1024);
  }, [nmSize]);
  const [packName, setPackName] = useState(profile);
  const [packVersion, setPackVersion] = useState("1.0.0");
  const [displayName, setDisplayName] = useState("");
  const [dshHint, setDshHint] = useState("");
  const [customHint, setCustomHint] = useState("");
  return (
    <div>
      {/* 三种去向平级选择：选中哪张卡，下方才出现对应表单 */}
      <div className="export-choices">
        <button
          type="button"
          className={`choice-card ${mode === "zip" ? "on" : ""}`}
          onClick={() => setMode("zip")}
          disabled={busy}
        >
          <div className="choice-title"><Icon name="export" /> 完整备份 zip</div>
          <div className="choice-desc">整个 profile 打包 zip，可原样恢复；可选择排除 node_modules 减小体积。</div>
        </button>
        <button
          type="button"
          className={`choice-card ${mode === "pack" ? "on" : ""}`}
          onClick={() => setMode("pack")}
          disabled={busy}
        >
          <div className="choice-title"><Icon name="package" /> 整合包 .dspack</div>
          <div className="choice-desc">DSH-PackForge 规范分享包；自动剔除 node_modules / 运行数据 / 凭据。</div>
        </button>
        <button
          type="button"
          className={`choice-card ${mode === "clone" ? "on" : ""}`}
          onClick={() => setMode("clone")}
          disabled={busy}
        >
          <div className="choice-title"><Icon name="plus" /> 克隆副本</div>
          <div className="choice-desc">本机同目录复制一份（自动 -1 递增名）；含 node_modules，立即可用。用于适配新版 DSH，原件不受影响。</div>
        </button>
      </div>

      {mode === "zip" && (
        <>
          <p className="modal-hint">
            node_modules 体积：
            {nmSize === null ? (
              <span className="size-pending" title="正在后台统计目录体积（数万文件，需要几秒）">计算中…</span>
            ) : (
              formatSize(nmSize)
            )}
            {nmSize !== null && nmSize > 20 * 1024 * 1024 ? "（较大，建议排除后导入再重建依赖）" : ""}
          </p>
          <label className="check-row">
            <input
              type="checkbox"
              checked={exclude}
              onChange={(e) => {
                excludeTouched.current = true;
                setExclude(e.target.checked);
              }}
            />
            排除 node_modules（压缩包更小；导入后可重建依赖）
          </label>
        </>
      )}
      {mode === "pack" && (
        <div className="pack-form">
          <div className="field-row">
            <label>
              包名（小写 slug）
              <input value={packName} onChange={(e) => setPackName(e.target.value)} placeholder="如 my-pack" />
            </label>
            <label>
              版本
              <input value={packVersion} onChange={(e) => setPackVersion(e.target.value)} placeholder="1.0.0" />
            </label>
          </div>
          <label>
            显示名（可选）
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="我的整合包" />
          </label>
          <label>
            适配版本（写入 manifest.dshVersion）
            <select value={dshHint} onChange={(e) => setDshHint(e.target.value)}>
              <option value="">（使用当前环境版本）</option>
              {versions.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
              <option value="__custom__">自定义…</option>
            </select>
          </label>
          {dshHint === "__custom__" && (
            <label>
              自定义 DSH 版本
              <input
                value={customHint}
                onChange={(e) => setCustomHint(e.target.value)}
                placeholder="如 0.1.7-rc.2（不要求本机已安装）"
              />
            </label>
          )}
          <p className="modal-hint">
            按 DSH-PackForge 规范导出 .dspack v3（含 manifest v5；自动排除 node_modules / 运行数据 / 凭据）。
            适配版本仅作提示，导入方会写入 profile 备注。
          </p>
        </div>
      )}
      {mode === "clone" && (
        <p className="modal-hint">
          复制整个 profile 到当前 profiles 目录，名字自动补 -1 递增（如 xxx-1）；
          node_modules 一并复制，克隆完立即可用，不打压缩包。
        </p>
      )}

      <div className="modal-actions">
        <button className="btn" onClick={onCancel} disabled={busy}>
          取消
        </button>
        {mode === "clone" ? (
          <button className="btn primary" onClick={onClone} disabled={busy}>
            {busy ? "克隆中..." : "开始克隆"}
          </button>
        ) : mode === "zip" ? (
          <button className="btn primary" onClick={() => onConfirmZip(exclude)} disabled={busy}>
            {busy ? "导出中..." : "选择位置并导出"}
          </button>
        ) : (
          <button
            className="btn primary"
            onClick={() =>
              onConfirmPack(
                packName,
                packVersion,
                displayName,
                dshHint === "__custom__" ? customHint : dshHint,
              )
            }
            disabled={busy || (dshHint === "__custom__" && !customHint.trim())}
          >
            {busy ? "导出中..." : "选择位置并导出"}
          </button>
        )}
      </div>
    </div>
  );
}

/** 新建 profile 表单：必选 profiles 目录（默认预填当前 profile 的来源目录，不是 profiles 则要求重选） */
function CreateProfileForm({
  busy,
  defaultDir,
  onCancel,
  onCreate,
}: {
  busy: boolean;
  /** 预填的目标 profiles 目录（默认值，可被「选择目录」覆盖） */
  defaultDir?: string;
  onCancel: () => void;
  onCreate: (name: string, profilesDir: string) => void;
}) {
  const [name, setName] = useState("");
  const [dir, setDir] = useState(defaultDir ?? "");
  const [err, setErr] = useState("");
  // 选到非 profiles 目录：预填值保留展示，但在重新选对之前不可提交
  const [dirInvalid, setDirInvalid] = useState(false);
  const pick = async () => {
    setErr("");
    const p = await pickFolder("选择 profiles 目录（文件夹名须为 profiles）");
    if (!p) return;
    // 严格：必须是 profiles 文件夹本体，否则要求重新选
    const leaf = p.split(/[\\/]/).filter(Boolean).pop() ?? "";
    if (leaf.toLowerCase() !== "profiles") {
      setDirInvalid(true);
      setErr("所选目录不是 profiles 文件夹（文件夹名须为 profiles），请重新选择");
      return;
    }
    setDirInvalid(false);
    setDir(p);
  };
  const submit = () => {
    const n = name.trim();
    if (!n) {
      setErr("请输入 profile 名称");
      return;
    }
    if (/[<>:"/\\|?*]/.test(n)) {
      setErr("名称不能包含 < > : \" / \\ | ? * 字符");
      return;
    }
    if (!dir.trim() || dirInvalid) {
      setErr("请选择 profiles 目录（文件夹名须为 profiles）");
      return;
    }
    onCreate(n, dir.trim());
  };
  return (
    <div>
      <label>
        Profile 名称
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="如：dev / test / 0.1.7-rc.2"
          autoFocus
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
      </label>
      <label>
        目标 profiles 目录（必选）
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            value={dir}
            readOnly
            placeholder="点击「选择目录」指定 profiles 文件夹"
            style={{ flex: 1 }}
          />
          <button type="button" className="btn tiny" onClick={pick} disabled={busy}>
            选择目录
          </button>
        </div>
        <div className="modal-hint" style={{ marginTop: 4, fontSize: 11 }}>
          默认取当前选中 profile 所在的 profiles 目录（未选中 profile 时为官方默认 DSH_HOME 下的
          profiles），可点「选择目录」更改
        </div>
      </label>
      {err && <div className="modal-err">{err}</div>}
      <div className="modal-actions">
        <button className="btn" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button
          className="btn primary"
          onClick={submit}
          disabled={busy || !name.trim() || !dir.trim() || dirInvalid}
        >
          {busy ? "创建中..." : "创建"}
        </button>
      </div>
    </div>
  );
}

/** npm 镜像源下拉预设（空 = npm 官方直连） */
const NPM_REGISTRY_PRESETS: { value: string; label: string }[] = [
  { value: "", label: "npm 官方源（直连）" },
  { value: "https://registry.npmmirror.com", label: "npmmirror（淘宝，默认推荐）" },
  { value: "https://mirrors.cloud.tencent.com/npm/", label: "腾讯云镜像" },
  { value: "https://repo.huaweicloud.com/repository/npm/", label: "华为云镜像" },
  { value: "__custom__", label: "自定义…" },
];

/** GitHub 下载镜像下拉预设（空 = 直连 GitHub） */
const GITHUB_MIRROR_PRESETS: { value: string; label: string }[] = [
  { value: "", label: "直连 GitHub（不做代理）" },
  { value: "https://gh-proxy.com", label: "gh-proxy.com（推荐）" },
  { value: "https://ghproxy.net", label: "ghproxy.net" },
  { value: "https://gh.ddlc.top", label: "gh.ddlc.top" },
  { value: "https://ghfast.top", label: "ghfast.top" },
  { value: "__custom__", label: "自定义…" },
];

/** 设置弹窗：npm 镜像源 + GitHub 镜像 + DSH 下载目录 */
function SettingsDialog({
  onClose,
  onSaved,
  theme,
  onThemeChange,
}: {
  onClose: () => void;
  onSaved: () => void;
  theme: string;
  onThemeChange: (t: string) => void;
}) {
  const [currentTheme, setCurrentTheme] = useState(theme);
  const [registry, setRegistry] = useState("");
  const [downloadDir, setDownloadDir] = useState("");
  const [githubMirror, setGithubMirror] = useState("");
  const [customMirrors, setCustomMirrors] = useState<string[]>([]);
  const [newMirror, setNewMirror] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [aboutOpen, setAboutOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  // 启动行为：开机自启本软件 / 启动后自动启动选中的 Profile（CLI/Web）/ 自动启动官方桌面端
  const [launchOnBoot, setLaunchOnBoot] = useState(false);
  const [autoStartProfile, setAutoStartProfile] = useState(false);
  const [autoStartOfficialDesktop, setAutoStartOfficialDesktop] = useState(false);
  // 拉杆即开即存：以「加载时的其他字段快照」提交，避免把未保存的镜像编辑一起带存
  const [settingsReady, setSettingsReady] = useState(false);
  const loadedSnapRef = useRef<{ npmRegistry: string; dshDownloadDir: string; githubMirror: string; githubMirrors: string[] }>({ npmRegistry: "", dshDownloadDir: "", githubMirror: "", githubMirrors: [] });
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downPercent, setDownPercent] = useState(0);
  const [downPath, setDownPath] = useState("");
  const [downErr, setDownErr] = useState("");
  const [closingForUpdate, setClosingForUpdate] = useState(false);

  // 监听更新下载进度
  useEffect(() => {
    const un = listen("update-download", (e) => {
      const p = e.payload as { done?: number | boolean; total?: number; percent?: number; path?: string; launched?: boolean };
      if (typeof p?.done === "boolean" || p?.path) {
        setDownloading(false);
        if (p.path) setDownPath(p.path);
      } else if (typeof p?.percent === "number") {
        setDownPercent(p.percent);
      }
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  useEffect(() => {
    api.getSettings().then((s) => {
      setRegistry(typeof s?.npmRegistry === "string" ? s.npmRegistry : "");
      setDownloadDir(typeof s?.dshDownloadDir === "string" ? s.dshDownloadDir : "");
      setGithubMirror(typeof s?.githubMirror === "string" ? s.githubMirror : "");
      setCustomMirrors(Array.isArray(s?.githubMirrors) ? s.githubMirrors : []);
      setLaunchOnBoot(!!s?.launchOnBoot);
      setAutoStartProfile(!!s?.autoStartProfile);
      setAutoStartOfficialDesktop(!!s?.autoStartOfficialDesktop);
      loadedSnapRef.current = {
        npmRegistry: typeof s?.npmRegistry === "string" ? s.npmRegistry : "",
        dshDownloadDir: typeof s?.dshDownloadDir === "string" ? s.dshDownloadDir : "",
        githubMirror: typeof s?.githubMirror === "string" ? s.githubMirror : "",
        githubMirrors: Array.isArray(s?.githubMirrors) ? s.githubMirrors : [],
      };
      setSettingsReady(true);
    }).catch((e) => setErr(String(e)));
  }, []);

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      await api.setSettings(registry, downloadDir, githubMirror, customMirrors, launchOnBoot, autoStartProfile, autoStartOfficialDesktop);
      onSaved();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  // 拉杆即开即存：乐观更新 UI，写盘失败回滚到旧值并提示；其他字段用加载时快照提交（不带未保存的编辑）
  const saveSwitch = async (patch: { launchOnBoot?: boolean; autoStartProfile?: boolean; autoStartOfficialDesktop?: boolean }) => {
    const lo = patch.launchOnBoot ?? launchOnBoot;
    const ap = patch.autoStartProfile ?? autoStartProfile;
    const ao = patch.autoStartOfficialDesktop ?? autoStartOfficialDesktop;
    const prevLo = launchOnBoot;
    const prevAp = autoStartProfile;
    const prevAo = autoStartOfficialDesktop;
    const snap = loadedSnapRef.current;
    if (patch.launchOnBoot !== undefined) setLaunchOnBoot(patch.launchOnBoot);
    if (patch.autoStartProfile !== undefined) setAutoStartProfile(patch.autoStartProfile);
    if (patch.autoStartOfficialDesktop !== undefined) setAutoStartOfficialDesktop(patch.autoStartOfficialDesktop);
    setBusy(true);
    setErr("");
    try {
      await api.setSettings(snap.npmRegistry, snap.dshDownloadDir, snap.githubMirror, snap.githubMirrors, lo, ap, ao);
    } catch (e) {
      setLaunchOnBoot(prevLo);
      setAutoStartProfile(prevAp);
      setAutoStartOfficialDesktop(prevAo);
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const addCustomMirror = () => {
    const t = newMirror.trim().replace(/\/+$/, "");
    if (!t) return;
    if (!/^https?:\/\//i.test(t)) {
      setErr("镜像需以 http:// 或 https:// 开头");
      return;
    }
    if (customMirrors.includes(t) || t === githubMirror.trim().replace(/\/+$/, "")) {
      setErr("该镜像已在列表中");
      return;
    }
    setCustomMirrors([...customMirrors, t]);
    setNewMirror("");
    setErr("");
  };

  // 当前值是否在预设内（决定下拉显示与是否出现自定义输入框）
  const inPresets = (value: string, presets: { value: string; label: string }[]) =>
    presets.some((p) => p.value === value);
  const selectValue = (value: string, presets: { value: string; label: string }[]) =>
    inPresets(value, presets) ? value : "__custom__";

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>设置</h3>
          <button className="btn tiny" onClick={onClose} disabled={busy}><Icon name="x" size={11} /></button>
        </div>
        <div className="settings-card">
          <div className="settings-card-title">外观</div>
        <label>
          界面外观主题
          <div className="theme-segmented">
            <button
              type="button"
              className={`theme-opt ${currentTheme === "dark" ? "active" : ""}`}
              onClick={() => {
                setCurrentTheme("dark");
                onThemeChange("dark");
              }}
            >
              <span className="theme-dot dark" /> 暗夜
            </button>
            <button
              type="button"
              className={`theme-opt ${currentTheme === "light" ? "active" : ""}`}
              onClick={() => {
                setCurrentTheme("light");
                onThemeChange("light");
              }}
            >
              <span className="theme-dot light" /> 浅白
            </button>
            <button
              type="button"
              className={`theme-opt ${currentTheme === "deepseek" ? "active" : ""}`}
              onClick={() => {
                setCurrentTheme("deepseek");
                onThemeChange("deepseek");
              }}
            >
              <span className="theme-dot deepseek" /> 浅蓝
            </button>
          </div>
        </label>
        </div>
        <div className="settings-card">
          <div className="settings-card-title">启动</div>
          <div className="settings-switch-row">
            <div>
              <div className="settings-switch-label">开机自动启动 DSH Manager</div>
              <div className="settings-switch-desc">登录 Windows 后自动打开本软件</div>
            </div>
            <button
              className={`switch ${launchOnBoot ? "on" : ""}`}
              role="switch"
              aria-label="开机自动启动 DSH Manager"
              aria-checked={launchOnBoot}
              onClick={() => saveSwitch({ launchOnBoot: !launchOnBoot })}
              disabled={busy || !settingsReady}
            >
              <span className="switch-knob" />
            </button>
          </div>
          <div className="settings-switch-row">
            <div>
              <div className="settings-switch-label">启动后自动启动选中的 DSH x Profile (CLI/Web)</div>
              <div className="settings-switch-desc">每次打开软件自动启动上次选中的 DSH x Profile（CLI/Web）组合</div>
            </div>
            <button
              className={`switch ${autoStartProfile ? "on" : ""}`}
              role="switch"
              aria-label="启动后自动启动选中的 DSH x Profile (CLI/Web)"
              aria-checked={autoStartProfile}
              onClick={() => saveSwitch({ autoStartProfile: !autoStartProfile })}
              disabled={busy || !settingsReady}
            >
              <span className="switch-knob" />
            </button>
          </div>
          <div className="settings-switch-row">
            <div>
              <div className="settings-switch-label">启动后自动启动官方桌面端</div>
              <div className="settings-switch-desc">每次打开软件自动启动 DeepSeek Harness 官方桌面客户端（需已安装）</div>
            </div>
            <button
              className={`switch ${autoStartOfficialDesktop ? "on" : ""}`}
              role="switch"
              aria-label="启动后自动启动官方桌面端"
              aria-checked={autoStartOfficialDesktop}
              onClick={() => saveSwitch({ autoStartOfficialDesktop: !autoStartOfficialDesktop })}
              disabled={busy || !settingsReady}
            >
              <span className="switch-knob" />
            </button>
          </div>
        </div>
        <div className="settings-card">
          <div className="settings-card-title">关于 / 更新</div>
        <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
          <button className="btn tiny" onClick={() => setAboutOpen(!aboutOpen)}>
            <Icon name="info" size={12} /> 关于本项目
          </button>
          <button
            className="btn tiny"
            disabled={checking}
            onClick={async () => {
              setChecking(true);
              setUpdateInfo(null);
              try {
                setUpdateInfo(await api.checkUpdate());
              } catch (e) {
                setUpdateInfo({ current: "", latest: "", hasUpdate: false, url: "", error: String(e) });
              } finally {
                setChecking(false);
              }
            }}
          >
            {checking ? "检查中…" : <><Icon name="refresh" /> 检查更新</>}
          </button>
        </div>
        {aboutOpen && (
          <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px", marginBottom: 10, fontSize: 12, lineHeight: 1.8 }}>
            <div><b>DSH Manager</b> <span style={{ color: "var(--text-dim)" }}>v0.3.31</span></div>
            <div style={{ color: "var(--text-dim)" }}>
              图形化 DSH 环境与插件管理工具（Tauri 2 + React）。仅管理本地 CLI 版 DSH；
              支持多版本下载、Profile 管理、插件安装、整合包、多实例独立运行。
            </div>
            <div style={{ marginTop: 6 }}>
              <button className="btn tiny" onClick={() => api.openUrl("https://github.com/Liaoyuanxinghuo/DSH-Plugin-Manager/")}>
                <Icon name="globe" /> 项目地址（GitHub）
              </button>
            </div>
            <div style={{ marginTop: 6 }}>
              QQ 交流群：<b>1044723843</b>
            </div>
          </div>
        )}
        {updateInfo && (
          <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px", marginBottom: 0, fontSize: 12, lineHeight: 1.8 }}>
            {updateInfo.error ? (
              <div style={{ color: "#ffb3ad" }}>{updateInfo.error}</div>
            ) : updateInfo.hasUpdate ? (
              <div>
                <div style={{ color: "#ffd479" }}>
                  发现新版本：当前 v{updateInfo.current} → v{updateInfo.latest}
                </div>
                {updateInfo.notes && (
                  <div
                    style={{
                      marginTop: 6,
                      fontSize: 12,
                      lineHeight: 1.7,
                      maxHeight: 120,
                      overflowY: "auto",
                      whiteSpace: "pre-line",
                      color: "var(--text-dim)",
                    }}
                  >
                    {updateInfo.notes}
                  </div>
                )}
                {!downloading && !downPath && (
                  <button
                    className="btn tiny"
                    style={{ marginTop: 6 }}
                    disabled={downloading}
                    onClick={async () => {
                      setDownloading(true);
                      setDownPercent(0);
                      setDownPath("");
                      setDownErr("");
                      try {
                        const path = await api.downloadUpdate(updateInfo.latest);
                        setDownPath(path);
                      } catch (e) {
                        setDownErr(String(e));
                        setDownloading(false);
                      }
                    }}
                  >
                    <Icon name="download" /> 下载 v{updateInfo.latest}
                  </button>
                )}
                {downloading && (
                  <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 8 }}>
                    <div style={{ flex: 1, height: 6, background: "var(--border)", borderRadius: 3, overflow: "hidden" }}>
                      <div style={{ width: `${downPercent}%`, height: "100%", background: "#5b8cff", transition: "width .15s" }} />
                    </div>
                    <span style={{ color: "var(--text-dim)", width: 44, textAlign: "right" }}>{downPercent}%</span>
                  </div>
                )}
                {downErr && <div style={{ color: "#ffb3ad", marginTop: 6 }}>{downErr}</div>}
                {downPath && (
                  <div style={{ marginTop: 6 }}>
                    <div style={{ color: "#7fd6a2", wordBreak: "break-all" }}>✅ 已保存：{downPath}</div>
                    <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                      <button className="btn tiny" onClick={() => api.openPath(downPath)}>
                        <Icon name="folder" /> 打开所在文件夹
                      </button>
                      <button
                        className="btn tiny"
                        disabled={closingForUpdate}
                        onClick={async () => {
                          setClosingForUpdate(true);
                          try {
                            await api.launchInstallerAndExit(downPath);
                          } catch (e) {
                            setDownErr(String(e));
                            setClosingForUpdate(false);
                          }
                        }}
                      >
                        {closingForUpdate ? "正在启动安装程序…" : <><Icon name="refresh" /> 关闭程序并更新</>}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div style={{ color: "var(--text)" }}>
                ✅ 已是最新版本（v{updateInfo.current || "?"}）{updateInfo.latest ? `（最新 v${updateInfo.latest}）` : ""}
              </div>
            )}
          </div>
        )}
        </div>
        <div className="settings-card">
          <div className="settings-card-title">网络镜像</div>
        <p className="modal-hint">
          npm 镜像源用于：插件市场/搜索、包信息查询、DSH 下载、写各 profile 的 .npmrc（插件安装）。
          <b>留空 = 不使用镜像源</b>（走 npm 官方源）。大陆网络可填
          <code>registry.npmmirror.com</code>。
        </p>
        <label>
          npm 镜像源（registry）
          <select
            value={selectValue(registry, NPM_REGISTRY_PRESETS)}
            onChange={(e) => {
              const v = e.target.value;
              setRegistry(v === "__custom__" ? "" : v);
            }}
          >
            {NPM_REGISTRY_PRESETS.map((p) => (
              <option key={p.value} value={p.value}>{p.label}</option>
            ))}
          </select>
        </label>
        {selectValue(registry, NPM_REGISTRY_PRESETS) === "__custom__" && (
          <label>
            自定义 npm 镜像源
            <input
              value={registry}
              onChange={(e) => setRegistry(e.target.value)}
              placeholder="https://registry.npmmirror.com"
            />
          </label>
        )}
        <label>
          GitHub 下载镜像
          <select
            value={selectValue(githubMirror, GITHUB_MIRROR_PRESETS)}
            onChange={(e) => {
              const v = e.target.value;
              setGithubMirror(v === "__custom__" ? "" : v);
            }}
          >
            {GITHUB_MIRROR_PRESETS.map((p) => (
              <option key={p.value} value={p.value}>{p.label}</option>
            ))}
          </select>
        </label>
        {selectValue(githubMirror, GITHUB_MIRROR_PRESETS) === "__custom__" && (
          <label>
            自定义 GitHub 镜像前缀
            <input
              value={githubMirror}
              onChange={(e) => setGithubMirror(e.target.value)}
              placeholder="https://gh-proxy.com"
            />
          </label>
        )}
        <label>
          额外 GitHub 镜像源（可添加多个，失败时自动切换）
          <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
            <input
              value={newMirror}
              onChange={(e) => setNewMirror(e.target.value)}
              placeholder="https://your-mirror.example"
              style={{ flex: 1 }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addCustomMirror();
                }
              }}
            />
            <button type="button" className="btn tiny" onClick={addCustomMirror}>
              <Icon name="plus" /> 添加
            </button>
          </div>
        </label>
        {customMirrors.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 10 }}>
            {customMirrors.map((m) => (
              <div key={m} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                <code style={{ flex: 1, wordBreak: "break-all" }}>{m}</code>
                <button
                  type="button"
                  className="btn tiny"
                  onClick={() => setCustomMirrors(customMirrors.filter((x) => x !== m))}
                >
                  删除
                </button>
              </div>
            ))}
          </div>
        )}
        </div>
        <div className="settings-card">
          <div className="settings-card-title">存储</div>
        <label>
          DSH 下载目录（多版本共存根目录）
          <input
            value={downloadDir}
            onChange={(e) => setDownloadDir(e.target.value)}
            placeholder="C:\dsh-versions"
          />
          <button
            className="btn tiny"
            style={{ marginTop: 4 }}
            onClick={async () => {
              const p = await pickFolder("选择 DSH 多版本下载根目录");
              if (p) setDownloadDir(p);
            }}
          >
            <Icon name="folder" /> 选择目录
          </button>
        </label>
        </div>
        {err && <div className="modal-err">{err}</div>}
        <div className="modal-actions">
          <button className="btn" onClick={onClose} disabled={busy}>取消</button>
          <button className="btn primary" onClick={save} disabled={busy || !downloadDir.trim()}>
            {busy ? "保存中..." : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** DSH 多版本下载弹窗 */
function DshDownloadDialog({ onClose, onInstalled }: { onClose: () => void; onInstalled: () => void }) {
  const [versions, setVersions] = useState<DshVersionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [dir, setDir] = useState("");
  const [ver, setVer] = useState("");
  const [installing, setInstalling] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [prog, setProg] = useState<{ bytes: number; total: number; percent: number } | null>(null);
  const [logs, setLogs] = useState<InstallLogLine[]>([]);
  const [err, setErr] = useState("");
  const [done, setDone] = useState<DshInstallResult | null>(null);

  // 安装计时：让用户知道安装仍在进行（npm 安装无进度输出，容易误以为卡死）
  useEffect(() => {
    if (!installing) {
      setElapsed(0);
      return;
    }
    setElapsed(0);
    const t = setInterval(() => setElapsed((e) => e + 1), 1000);
    return () => clearInterval(t);
  }, [installing]);

  useEffect(() => {
    let alive = true;
    const unLogListeners: (() => void)[] = [];
    api.getSettings().then((s) => { if (alive && typeof s?.dshDownloadDir === "string") setDir(s.dshDownloadDir); }).catch(() => {});
    api.listDshVersions()
      .then((vs) => {
        if (!alive) return;
        setVersions(vs);
        // 默认选中 latest（带 latest tag 或第一个）
        const latest = vs.find((v) => v.tags.includes("latest")) ?? vs[0];
        if (latest) setVer(latest.version);
      })
      .catch((e) => setErr(String(e)))
      .finally(() => { if (alive) setLoading(false); });
    // 监听安装日志事件（install-log / install-done）；非 Tauri 环境（测试）忽略
    import("@tauri-apps/api/event").then(({ listen }) => {
      if (!alive) return;
      try {
        listen<InstallLogLine>("install-log", (e) => {
          if (alive) setLogs((prev) => [...prev.slice(-200), e.payload]);
        }).then((un) => unLogListeners.push(un)).catch(() => {});
        listen("install-done", () => {}).then((un) => unLogListeners.push(un)).catch(() => {});
        listen<{ bytes: number; total: number; percent: number }>("install-progress", (e) => {
          if (alive) setProg(e.payload);
        }).then((un) => unLogListeners.push(un)).catch(() => {});
      } catch {
        // 无 Tauri IPC 桥时忽略
      }
    }).catch(() => {});
    return () => {
      alive = false;
      unLogListeners.forEach((u) => u());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const start = async () => {
    if (!ver || !(dir ?? "").trim()) return;
    setInstalling(true);
    setErr("");
    setDone(null);
    setLogs([]);
    try {
      const r = await api.installDshVersion(ver, dir);
      setDone(r);
      if (r.success && r.binPath) {
        // 添加为手动环境（命令 = dsh.cmd 路径）
        try {
          await api.addManualEnv(`dsh ${r.version}`, r.binPath);
          setErr("");
          onInstalled();
        } catch (ae) {
          setErr(`安装成功但添加环境失败：${String(ae)}（可点击「扫本体」扫描该目录添加）`);
        }
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div className="modal-mask">
      <div className="modal install-modal">
        <div className="modal-head">
          <h3>下载 DSH 版本</h3>
          <button className="btn tiny" onClick={onClose} disabled={installing}>×</button>
        </div>
        {loading ? (
          <div className="empty">加载版本列表...</div>
        ) : (
          <>
            <div className="row">
              <input
                className="input grow"
                value={dir}
                onChange={(e) => setDir(e.target.value)}
                placeholder="下载根目录（每版本独立子目录）"
              />
              <button className="btn tiny" onClick={async () => { const p = await pickFolder("选择下载根目录"); if (p) setDir(p); }}>
                <Icon name="folder" size={12} />
              </button>
            </div>
            <div className="ver-list" style={{ maxHeight: 260 }}>
              {versions.map((v) => (
                <div
                  key={v.version}
                  className={`ver-row ${ver === v.version ? "active" : ""}`}
                  onClick={() => setVer(v.version)}
                >
                  <span className="ver-no">{v.version}</span>
                  <span className="tag-row" style={{ marginTop: 0 }}>
                    {v.tags.map((t) => (
                      <span key={t} className="tag-latest tag">{t}</span>
                    ))}
                  </span>
                </div>
              ))}
            </div>
            {err && <div className="error">{err}</div>}
            {done && (
              <div className={done.success ? "info" : "error"}>
                {done.success ? `✅ ${done.summary}` : `❌ ${done.summary}`}
              </div>
            )}
            {installing && prog && prog.percent !== 4294967295 && prog.percent > 0 && (
              <div className="install-progress">
                <div className="bar"><div className="bar-fill" style={{ width: `${Math.min(100, Math.max(3, prog.percent))}%` }} /></div>
                <div className="bar-text">
                  {Math.round(prog.percent)}% · 已安装 {(prog.bytes / 1024 / 1024).toFixed(1)} MB / {(prog.total / 1024 / 1024).toFixed(1)} MB（参考）
                </div>
              </div>
            )}
            {installing && prog && prog.percent === 4294967295 && (
              <div className="install-progress">
                <div className="bar"><div className="bar-fill indeterminate" /></div>
                <div className="bar-text">已安装 {(prog.bytes / 1024 / 1024).toFixed(1)} MB（估算中…）</div>
              </div>
            )}
            {logs.length > 0 && (
              <div className="log-box" style={{ maxHeight: 120 }}>
                {logs.map((l, i) => (
                  <div key={i} className={`log-line ${logLineClass(l)}`}>{l.line}</div>
                ))}
              </div>
            )}
            <div className="modal-actions">
              <button className="btn" onClick={onClose} disabled={installing}>关闭</button>
              <button className="btn primary" onClick={start} disabled={installing || !ver || !(dir ?? "").trim()}>
                {installing ? `下载安装中...（已运行 ${elapsed}s）` : <><Icon name="download" /> 安装 dsh {ver}</>}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}


// ==================== 导入对话框（完整 zip / 整合包） ====================
function ImportDialog({
  envId,
  envName,
  profilesDir,
  onClose,
  onImported,
  setGlobalError,
  setGlobalInfo,
}: {
  envId: string;
  envName: string;
  profilesDir: string;
  onClose: () => void;
  onImported: (finalNames: string[], profilesDir?: string) => void;
  setGlobalError: (m: string) => void;
  setGlobalInfo: (m: string) => void;
}) {
  const [step, setStep] = useState<"choose" | "pack-source" | "pack-online" | "busy">("choose");
  const [marketPacks, setMarketPacks] = useState<PackMarketEntry[] | null>(null);
  const [marketErr, setMarketErr] = useState("");
  const [loadingMarket, setLoadingMarket] = useState(false);
  // 历史版本（懒加载：展开卡片时才拉该包的 GitHub Releases）
  const [histOpen, setHistOpen] = useState<string | null>(null);
  const [histCache, setHistCache] = useState<Record<string, PackVersionInfo[]>>({});
  const [histLoading, setHistLoading] = useState<Record<string, boolean>>({});
  const [histErr, setHistErr] = useState<Record<string, string>>({});
  const [logs, setLogs] = useState<InstallLogLine[]>([]);
  const [installing, setInstalling] = useState(false);
  const [done, setDone] = useState<{ success: boolean; summary: string } | null>(null);
  const unsubsRef = useRef<Array<() => void>>([]);
  // 导入目标目录：默认记住上次选择的目录，否则用当前选中 profile 的来源目录
  const [targetDir, setTargetDir] = useState<string>(() => {
    const saved = localStorage.getItem("dshpm-import-dir");
    return saved || profilesDir;
  });
  const chooseTargetDir = async () => {
    const chosen = await pickFolder("选择 DSH_HOME 或 profiles 目录（目标目录名必须为 profiles）");
    if (!chosen) return;
    const target = chosen.replace(/[\\/]+$/, "");
    if (!target.toLowerCase().endsWith("profiles")) {
      setGlobalError("目标目录名必须以 profiles 结尾，请重新选择（例如选择 DSH_HOME\profiles 目录）");
      return;
    }
    setTargetDir(target);
    localStorage.setItem("dshpm-import-dir", target);
  };

  // 监听依赖重建日志（dsh plugin install 流式输出）
  useEffect(() => {
    let alive = true;
    (async () => {
      const unLog = await listen<InstallLogLine>("install-log", (e) => {
        if (alive) setLogs((prev) => [...prev.slice(-400), e.payload]);
      });
      const unDone = await listen<InstallDone>("install-done", (e) => {
        if (!alive) return;
        if (e.payload.success) {
          setLogs((prev) => [...prev, { line: "✅ 依赖重建完成", kind: "stdout" }]);
        } else {
          setLogs((prev) => [...prev, { line: "❌ 依赖重建失败（可稍后在插件管理中「修复依赖」重试）", kind: "stderr" }]);
        }
      });
      if (alive) unsubsRef.current = [unLog, unDone];
    })();
    return () => {
      alive = false;
      unsubsRef.current.forEach((u) => u());
      unsubsRef.current = [];
    };
  }, []);

  const close = () => {
    if (installing) return;
    setDone(null);
    setLogs([]);
    onClose();
  };

  const finish = async (result: PackImportResult) => {
    setGlobalInfo(
      `整合包导入成功：${result.finalNames.join("、")}${result.renamed ? "（重名已自动改名）" : ""}${result.homeWritten ? `，写入全局文件 ${result.homeWritten} 个` : ""}${result.dshHint ? ` · 已写入备注适配版本 DSH ${result.dshHint}` : ""}`,
    );
    onImported(result.finalNames, targetDir);
    close();
  };

  // 导入整合包 + 逐个重建依赖（日志展示）；dshHint = 外部已知适配版本（市场索引/Release 提取），
  // 仅当包内 manifest 没写 dshVersion 时作兜底写入备注
  const importAndInstall = async (packPath: string, dshHint?: string) => {
    if (installing) return;
    setInstalling(true);
    setLogs([]);
    setDone(null);
    setGlobalError("");
    setStep("busy");
    try {
      const r = await api.importPack(envId, packPath, targetDir, dshHint);
      setLogs((prev) => [...prev, { line: `已落盘：${r.finalNames.join("、")}，开始重建依赖…`, kind: "stdout" }]);
      for (const name of r.finalNames) {
        setLogs((prev) => [...prev, { line: `── 重建 ${name} 依赖（dsh plugin install）`, kind: "stdout" }]);
        const out = await api.fixDeps(envId, name, targetDir);
        if (!out.success) {
          setDone({ success: false, summary: `依赖重建失败（${name}）：${out.summary}` });
          setInstalling(false);
          return;
        }
      }
      await finish(r);
    } catch (e) {
      setGlobalError(String(e));
      setInstalling(false);
    }
  };

  // 在线市场列表（后端有进程级缓存：首次拉网，之后读缓存；force 绕过缓存）
  const loadMarket = async (force = false) => {
    if (loadingMarket) return;
    setLoadingMarket(true);
    setMarketErr("");
    try {
      const list = await api.marketPacks(force);
      setMarketPacks(list);
      setStep("pack-online");
    } catch (e) {
      setMarketErr(String(e));
    } finally {
      setLoadingMarket(false);
    }
  };

  // 拉取某包历史版本（失败可重试；按包粒度 loading，互不阻塞）
  const loadHistory = async (mp: PackMarketEntry) => {
    if (histCache[mp.id] || histLoading[mp.id]) return;
    setHistLoading((p) => ({ ...p, [mp.id]: true }));
    setHistErr((p) => ({ ...p, [mp.id]: "" }));
    try {
      const list = await api.listPackVersions(mp.owner, mp.repo);
      setHistCache((p) => ({ ...p, [mp.id]: list }));
    } catch (e) {
      setHistErr((p) => ({ ...p, [mp.id]: String(e) }));
    } finally {
      setHistLoading((p) => ({ ...p, [mp.id]: false }));
    }
  };

  // 展开/收起某包的历史版本（首次展开时拉取）
  const toggleHistory = (mp: PackMarketEntry) => {
    if (histOpen === mp.id) {
      setHistOpen(null);
      return;
    }
    setHistOpen(mp.id);
    if (!histCache[mp.id]) loadHistory(mp);
  };

  // 从市场条目的 downloadUrl 判断是否 GitHub Release 形态（只有这种才有历史版本可查）
  const isGhReleasePack = (mp: PackMarketEntry) =>
    /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//.test(mp.downloadUrl);

  return (
    <div className="modal-mask" onClick={close}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 620 }}>
        <div className="modal-head">
          <h3>导入 Profile（目标：{envName}）</h3>
          <button className="btn tiny" onClick={close} disabled={installing}><Icon name="x" size={11} /></button>
        </div>
        <p className="modal-hint">
          导入到 profiles 目录：{targetDir || "（当前环境默认）"}；重名自动改名。
          <button className="btn tiny" onClick={chooseTargetDir} style={{ marginLeft: 10 }} disabled={installing}>
            选择目录
          </button>
        </p>

        {step === "choose" && (
          <div className="import-choices">
            <button className="choice-card" onClick={async () => {
              const path = await pickZipFile();
              if (!path) return;
              setInstalling(true);
              try {
                const r = await api.importProfile(envId, path, targetDir);
                setGlobalInfo(
                  r.renamed
                    ? `导入成功：原 "${r.profileName}" 与现有重名，已改名为 "${r.finalName}"（${r.pluginCount} 个插件）`
                    : `导入成功：${r.finalName}（${r.pluginCount} 个插件）`,
                );
                onImported([r.finalName], targetDir);
                setInstalling(false);
                close();
              } catch (e) {
                setGlobalError(String(e));
                setInstalling(false);
              }
            }} disabled={installing}>
              <div className="choice-title"><Icon name="export" /> 完整 profile zip</div>
              <div className="choice-desc">整目录打包（含数据），原样恢复；兼容旧版备份。</div>
            </button>
            <button className="choice-card" onClick={() => setStep("pack-source")} disabled={installing}>
              <div className="choice-title"><Icon name="package" /> 整合包（.dspack）</div>
              <div className="choice-desc">DSH-PackForge 规范：配置 + 插件 + patch，导入后自动重建依赖。</div>
            </button>
          </div>
        )}

        {step === "pack-source" && (
          <div className="import-choices">
            <button className="choice-card" onClick={() => loadMarket()} disabled={loadingMarket || installing}>
              <div className="choice-title"><Icon name="globe" /> 在线下载整合包</div>
              <div className="choice-desc">浏览 dsh-pack-market 整合包市场，下载并校验 SHA-256 后导入。</div>
              {loadingMarket && <div className="dim">加载市场…</div>}
            </button>
            <button className="choice-card" onClick={async () => {
              const path = await pickDspackFile();
              if (!path) return;
              importAndInstall(path);
            }} disabled={installing}>
              <div className="choice-title"><Icon name="floppy" /> 本地导入整合包</div>
              <div className="choice-desc">选择本地 .dspack 文件（他人分享 / 已下载的整合包）。</div>
            </button>
            {marketErr && <div className="error">{marketErr}</div>}
          </div>
        )}

        {step === "pack-online" && (
          <div>
            <div className="row" style={{ marginBottom: 8 }}>
              <span className="dim" style={{ fontSize: 12 }}>
                市场数据本次运行内已缓存，作者发布新包后可手动刷新
              </span>
              <span className="flex-spacer" />
              <button className="btn tiny" disabled={loadingMarket || installing} onClick={() => loadMarket(true)}>
                刷新
              </button>
            </div>
            {loadingMarket && <div className="dim" style={{ marginBottom: 6 }}>加载市场…</div>}
            {marketErr && <div className="error">{marketErr}</div>}
            {marketPacks && marketPacks.length === 0 && <div className="empty">市场暂无整合包</div>}
            <div className="pack-list">
              {marketPacks?.map((mp) => (
                <div key={mp.id} className="pack-item">
                  <div className="pack-item-head">
                    <span className="pack-name">{mp.displayName || mp.name}</span>
                    <span className="tag">v{mp.version}</span>
                    {mp.packType === "dshhome" && <span className="tag">多 profile</span>}
                    {mp.dshVersion && <span className="tag">dsh {mp.dshVersion}</span>}
                  </div>
                  <div className="pack-desc">
                    {mp.description || "（无描述）"}
                    {mp.author && <span className="dim"> — {mp.author}</span>}
                  </div>
                  <div className="pack-meta">
                    {mp.bundleCount > 0 && `${mp.bundleCount} bundle`}
                    {mp.depCount > 0 && ` · ${mp.depCount} 依赖`}
                    {mp.updatedAt && ` · 更新于 ${mp.updatedAt}`}
                    {mp.sha256 ? ` · ${formatSize(mp.size)}` : " · 无哈希（跳过校验）"}
                  </div>
                  <div className="pack-actions">
                    <button
                      className="btn tiny primary"
                      disabled={installing}
                      onClick={async () => {
                        try {
                          const local = await api.downloadPack(mp.downloadUrl, mp.sha256, mp.size);
                          await importAndInstall(local, mp.dshVersion);
                        } catch (e) {
                          setGlobalError(String(e));
                        }
                      }}
                    >
                      下载并导入
                    </button>
                    {isGhReleasePack(mp) && (
                      <button className="btn tiny" disabled={installing} onClick={() => toggleHistory(mp)}>
                        {histOpen === mp.id ? "收起历史" : "历史版本"}
                      </button>
                    )}
                  </div>
                  {histOpen === mp.id && (
                    <div className="pack-versions">
                      {histLoading[mp.id] && <div className="dim" style={{ padding: "6px 2px" }}>拉取历史版本…</div>}
                      {histErr[mp.id] && (
                        <div className="pack-ver-err">
                          历史版本获取失败（网络原因可稍后重试）
                          <button className="btn tiny" style={{ marginLeft: 8 }} onClick={() => loadHistory(mp)}>重试</button>
                        </div>
                      )}
                      {histCache[mp.id]?.length === 0 && <div className="dim" style={{ padding: "6px 2px" }}>该仓库没有可用的历史 Release 附件</div>}
                      {histCache[mp.id]?.map((v) => {
                        const latest = v.tag === mp.version || v.tag === `v${mp.version}`;
                        return (
                          <div key={v.tag} className={`pack-ver${latest ? " latest" : ""}`}>
                            <div className="pack-ver-head">
                              <span className="pack-ver-tag">{v.tag}</span>
                              {v.prerelease && <span className="tag hint">pre</span>}
                              {latest && <span className="tag">索引最新</span>}
                              {v.dshHint ? <span className="tag ok">适配 DSH {v.dshHint}</span> : <span className="tag">未标注适配</span>}
                              <span className="dim pack-ver-sub">{v.publishedAt}{v.size > 0 && ` · ${formatSize(v.size)}`}</span>
                              <span className="flex-spacer" />
                              <button
                                className="btn tiny primary"
                                disabled={installing}
                                onClick={async () => {
                                  try {
                                    const local = await api.downloadPack(v.downloadUrl, v.sha256, v.size);
                                    await importAndInstall(local, v.dshHint);
                                  } catch (e) {
                                    setGlobalError(String(e));
                                  }
                                }}
                              >
                                下载并导入
                              </button>
                            </div>
                            {v.notes && <div className="pack-ver-notes">{v.notes}</div>}
                            {!v.sha256 && <div className="dim" style={{ fontSize: 11 }}>⚠ 无哈希（跳过校验）</div>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {step === "busy" && (
          <div>
            <p className="modal-hint">正在导入并重建依赖（pnpm install），请稍候…</p>
            {logs.length > 0 && (
              <div className="log-box" style={{ maxHeight: 220 }}>
                {logs.map((l, i) => (
                  <div key={i} className={`log-line ${logLineClass(l)}`}>{l.line}</div>
                ))}
              </div>
            )}
            {done && (
              <div className={done.success ? "info" : "error"}>{done.success ? `✅ ${done.summary}` : `❌ ${done.summary}`}</div>
            )}
          </div>
        )}

        {step !== "busy" && !installing && (
          <div className="modal-actions">
            <button className="btn" onClick={() => (step === "pack-source" ? setStep("choose") : setStep("pack-source"))}>
              返回
            </button>
            <button className="btn" onClick={close}>关闭</button>
          </div>
        )}
      </div>
    </div>
  );
}

// ==================== 备注对话框（右键 profile，仅提示无约束） ====================
// ==================== 重命名 Profile 对话框 ====================
// ==================== 会话修复对话框（界面按 dsh-session-compat-fix 插件设置页布局） ====================
/** 提示信息里的短路径：取最后两级（工作区/会话目录） */
function shortName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join("/");
}

function SessionFixDialog({
  envId,
  envVersion,
  profile,
  onClose,
  setGlobalInfo,
}: {
  envId: string;
  envVersion: string;
  profile: string;
  onClose: () => void;
  setGlobalInfo: (m: string) => void;
}) {
  const [vocabs, setVocabs] = useState<SessionVocabInfo[]>([]);
  const [ver, setVer] = useState("");
  const [customDir, setCustomDir] = useState("");
  const [scan, setScan] = useState<SessionScanResult | null>(null);
  const [scanned, setScanned] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"" | "scan" | "fix" | "detail" | "restore" | "truncate">("");
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [detail, setDetail] = useState<{ item: SessionScanItem; backups: SessionBackupEntry[] } | null>(
    null,
  );

  const runScan = async (version: string): Promise<SessionScanResult | null> => {
    setBusy("scan");
    setErr("");
    setNotice("");
    try {
      const r = await api.sessionScan(envId, version, customDir.trim() || undefined);
      setScan(r);
      setScanned(true);
      // 默认勾选全部故障会话
      setSelected(new Set(r.items.filter((i) => i.faulty).map((i) => i.path)));
      return r;
    } catch (e) {
      setErr(String(e));
      return null;
    } finally {
      setBusy("");
    }
  };

  // 初始版本：env 版本精确命中用它；否则取「退一步」的次新版本（插件同款默认）
  useEffect(() => {
    let alive = true;
    api
      .sessionVocab(envId)
      .then((list) => {
        if (!alive) return;
        setVocabs(list);
        const exact = list.find((v) => v.version === envVersion)?.version;
        const fallback = list.length > 1 ? list[list.length - 2].version : list[0]?.version ?? "";
        const init = exact ?? fallback;
        setVer(init);
        if (init) void runScan(init);
      })
      .catch((e) => alive && setErr(String(e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [envId, envVersion]);

  const openDetail = async (it: SessionScanItem) => {
    setBusy("detail");
    setErr("");
    setNotice("");
    try {
      const backups = await api.sessionBackups(envId, it.path);
      setDetail({ item: it, backups });
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy("");
    }
  };

  /** 操作后用重扫结果刷新详情面板（同路径找回最新状态与备份列表） */
  const refreshDetail = async (path: string, rs: SessionScanResult | null) => {
    try {
      const s = rs ?? (await api.sessionScan(envId, ver, customDir.trim() || undefined));
      const item = s.items.find((i) => i.path === path);
      if (!item) {
        setDetail(null);
        return;
      }
      const backups = await api.sessionBackups(envId, path);
      setDetail({ item, backups });
    } catch {
      setDetail(null);
    }
  };

  /** 修复（批量或单个，详情面板「修复此会话」复用） */
  const doFix = async (paths: string[]) => {
    if (paths.length === 0 || busy !== "") return;
    if (!window.confirm(`将修复 ${paths.length} 个会话。修复前会自动完整备份原文件。确定继续？`)) return;
    setBusy("fix");
    setErr("");
    setNotice("");
    try {
      const r = await api.sessionFix(envId, ver, paths);
      const v = r.outcomes;
      const fixed = v.filter((o) => o.status === "fixed");
      const skipped = v.filter((o) => o.status === "skipped").length;
      const failedList = v.filter((o) => o.status === "failed");
      const marked = fixed.reduce((s, o) => s + o.fixedLines, 0);
      setNotice(
        `修复完成：${fixed.length} 个会话已修复（补标记 ${marked} 条）` +
          (skipped ? ` · 跳过 ${skipped} 个` : "") +
          (failedList.length ? ` · 失败 ${failedList.length} 个` : ""),
      );
      if (failedList.length) {
        setErr(failedList.map((f) => `${shortName(f.path)}: ${f.reason}`).join("\n"));
      } else if (skipped) {
        setErr("该会话最近仍在写入，已跳过。请先关闭该会话后重试。");
      }
      setGlobalInfo(`会话修复完成：${fixed.length} 个会话，补标记 ${marked} 行（原文件已备份）`);
      const rs = await runScan(ver);
      if (detail) await refreshDetail(detail.item.path, rs);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy("");
    }
  };

  /** 截断回滚（破坏性兜底，单会话） */
  const doTruncateOne = async (path: string) => {
    if (busy !== "") return;
    if (
      !window.confirm(
        "危险操作：将删除第一个低版本不识别的事件及其之后的所有内容，后续对话会丢失。建议优先使用「修复」。确定继续？",
      )
    )
      return;
    setBusy("truncate");
    setErr("");
    setNotice("");
    try {
      const r = await api.sessionTruncate(envId, ver, [path]);
      const o = r.outcomes[0];
      if (o?.status === "truncated") {
        setNotice(`已截断：从 seq ${o.removedFromSeq ?? "?"} 起删除 ${o.removedCount} 条事件`);
        setGlobalInfo(`会话已截断：删除 ${o.removedCount} 行（原文件已备份）`);
      } else if (o?.status === "skipped") {
        setErr(o.reason || "会话近期仍在写入，已跳过");
      } else if (o?.status === "failed") {
        setErr(`${shortName(path)}: ${o.reason}`);
      }
      const rs = await runScan(ver);
      if (detail) await refreshDetail(path, rs);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy("");
    }
  };

  /** 按备份回滚单个会话（详情面板「备份列表」） */
  const doRestore = async (b: SessionBackupEntry) => {
    if (busy !== "" || !detail) return;
    if (!window.confirm("将把该会话恢复为备份时的内容，当前状态会先另存为 pre-restore 备份。确定继续？"))
      return;
    setBusy("restore");
    setErr("");
    setNotice("");
    try {
      await api.sessionRestore(envId, detail.item.path, b.setDir, b.backupName);
      setNotice(`已回滚到备份 ${b.setDir}`);
      const rs = await runScan(ver);
      await refreshDetail(detail.item.path, rs);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy("");
    }
  };

  const toggle = (path: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const selectAllDamaged = () =>
    setSelected(new Set((scan?.items ?? []).filter((i) => i.faulty).map((i) => i.path)));

  const statusBadge = (it: SessionScanItem): [string, string] =>
    !it.readable ? ["unreadable", "不可读"] : it.faulty ? ["contaminated", "需修复"] : ["healthy", "正常"];

  const items = scan?.items ?? [];
  const healthy = items.filter((i) => i.readable && !i.faulty).length;
  const contaminated = items.filter((i) => i.faulty).length;
  const unreadable = items.filter((i) => !i.readable).length;

  return (
    <div className="modal-mask" onClick={busy ? undefined : onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 820 }}>
        <div className="modal-head">
          <h3>会话修复 — Profile「{profile}」</h3>
          <button className="btn tiny" onClick={onClose} disabled={busy !== ""}>
            <Icon name="x" size={11} />
          </button>
        </div>
        <div className="sfix-head">
          <h4 className="sfix-title">会话版本兼容修复</h4>
          <p className="sfix-sub">
            高版本 DSH 打开旧会话时会写入它新增的事件类型，低版本不认识这些事件，就会拒绝加载整个会话日志。
            修复只给这些事件加上 <code>ignorable</code> 标记，不改动任何聊天内容，也不调整序号。
          </p>
        </div>
        <div className="sfix-bar" style={{ marginBottom: 10 }}>
          <span className="sfix-summary">目标低版本</span>
          <select
            className="input"
            style={{ width: "auto" }}
            value={ver}
            disabled={busy !== ""}
            onChange={(e) => {
              setVer(e.target.value);
              void runScan(e.target.value);
            }}
          >
            {vocabs.map((v) => (
              <option key={v.version} value={v.version}>
                {v.version}（{v.count} 种{v.builtin ? "" : " · 探测"}）
              </option>
            ))}
          </select>
          <button className="btn primary" disabled={busy !== ""} onClick={() => void runScan(ver)}>
            {busy === "scan" ? "扫描中…" : "扫描会话"}
          </button>
          <button className="btn" disabled={busy !== "" || selected.size === 0} onClick={() => void doFix([...selected])}>
            {busy === "fix" ? "修复中…" : `修复选中项 (${selected.size})`}
          </button>
          <button className="btn" disabled={busy !== "" || items.length === 0} onClick={selectAllDamaged}>
            全选故障会话
          </button>
          {scan && (
            <span className="sfix-summary">
              共 {items.length} 个会话 · 正常 {healthy} · 需修复 {contaminated} · 不可读 {unreadable}
            </span>
          )}
        </div>
        <div className="sfix-bar" style={{ marginBottom: 10 }}>
          <input
            className="input grow"
            style={{ fontSize: 12 }}
            placeholder="会话目录（留空 = 当前环境默认 sessions 目录）"
            value={customDir}
            onChange={(e) => setCustomDir(e.target.value)}
            disabled={busy !== ""}
          />
        </div>
        {err && <div className="sfix-alert" style={{ marginBottom: 10 }}>{err}</div>}
        {notice && <div className="sfix-ok" style={{ marginBottom: 10 }}>{notice}</div>}
        {items.length === 0 ? (
          <div className="sfix-empty">{scanned ? "会话目录为空或无会话文件" : "选择目标版本后点击「扫描会话」"}</div>
        ) : (
          <div className="sfix-list" style={{ marginBottom: detail ? 10 : 0 }}>
            <div className="sfix-row sfix-row-head">
              <span />
              <span>状态</span>
              <span>会话</span>
              <span>低版本不识别的类型</span>
              <span />
            </div>
            {items.map((it) => {
              const [cls, label] = statusBadge(it);
              const unknownText = it.unknown.map((u) => `${u.kind}×${u.count}`).join("  ") || "—";
              return (
                <div key={it.path} className="sfix-row">
                  {it.faulty ? (
                    <input type="checkbox" checked={selected.has(it.path)} disabled={busy !== ""} onChange={() => toggle(it.path)} />
                  ) : (
                    <span className="sfix-muted">·</span>
                  )}
                  <span>
                    <span className={`sfix-badge sfix-badge-${cls}`}>{label}</span>
                  </span>
                  <div title={`${it.workspace}\n${it.path}`}>
                    <div className="sfix-name">
                      {it.title || it.sessionId}
                      {it.active && <span className="sfix-muted">（活跃）</span>}
                      {it.readable && it.tornTail && <span className="sfix-muted">（断尾）</span>}
                    </div>
                    <div className="sfix-mono sfix-muted">{it.workspace} / {it.sessionId}</div>
                  </div>
                  <div className="sfix-types" title={unknownText}>
                    {unknownText}
                  </div>
                  <div className="sfix-bar">
                    <span className="sfix-muted">{formatSize(it.size)}</span>
                    <button className="btn" disabled={busy !== ""} onClick={() => void openDetail(it)}>
                      详情
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {detail && (
          <div className="sfix-detail">
            <div className="sfix-bar">
              <strong>{detail.item.title || detail.item.sessionId}</strong>
              <span className={`sfix-badge sfix-badge-${statusBadge(detail.item)[0]}`}>{statusBadge(detail.item)[1]}</span>
              {detail.item.active && <span className="sfix-muted">活跃（近期仍在写入）</span>}
              {detail.item.readable && detail.item.tornTail && <span className="sfix-muted">尾部不完整</span>}
              <div className="sfix-spacer" />
              {detail.item.faulty && (
                <button className="btn primary" disabled={busy !== ""} onClick={() => void doFix([detail.item.path])}>
                  {busy === "fix" ? "修复中…" : "修复此会话"}
                </button>
              )}
              {detail.item.faulty && (
                <button className="btn danger" disabled={busy !== ""} onClick={() => void doTruncateOne(detail.item.path)}>
                  {busy === "truncate" ? "截断中…" : "截断回滚"}
                </button>
              )}
              <button className="btn" onClick={() => setDetail(null)}>关闭</button>
            </div>
            <dl className="sfix-kv">
              <dt>Session ID</dt>
              <dd className="sfix-mono" title={detail.item.sessionId}>{detail.item.sessionId}</dd>
              <dt>事件数</dt>
              <dd>{detail.item.lines}</dd>
              <dt>最大 seq</dt>
              <dd>{detail.item.maxSeq >= 0 ? detail.item.maxSeq : "-"}</dd>
              <dt>格式版本</dt>
              <dd>{detail.item.formatVersion ?? "-"}</dd>
              <dt>大小</dt>
              <dd>{formatSize(detail.item.size)}</dd>
              <dt>修改时间</dt>
              <dd>{detail.item.modified}</dd>
              <dt>路径</dt>
              <dd className="sfix-mono" title={detail.item.path}>{detail.item.path}</dd>
            </dl>
            {detail.item.unknown.length > 0 ? (
              <div style={{ marginBottom: 10 }}>
                <div className="sfix-types" style={{ marginBottom: 4 }}>低版本不识别的类型</div>
                {detail.item.unknown.map((u) => (
                  <div key={u.kind} className="sfix-mono sfix-muted" style={{ marginBottom: 2 }}>
                    {u.kind}  ×{u.count}  seq[{u.seqs.slice(0, 24).join(", ")}{u.seqs.length > 24 ? ", …" : ""}]
                  </div>
                ))}
              </div>
            ) : (
              detail.item.readable && <div className="sfix-ok" style={{ marginBottom: 10 }}>目标版本可正常读取该会话</div>
            )}
            <div>
              <div className="sfix-types sfix-muted" style={{ marginBottom: 4 }}>
                备份列表（{detail.backups.length}）
              </div>
              {detail.backups.length === 0 ? (
                <div className="sfix-muted">暂无备份</div>
              ) : (
                detail.backups.map((b) => (
                  <div key={b.setDir + b.backupName} className="sfix-bar" style={{ marginBottom: 4 }}>
                    <span className="sfix-mono">{b.setDir}</span>
                    <span className="sfix-muted">
                      {b.trigger} · {b.createdAt} · 适配 {b.targetVersion} · {formatSize(b.bytes)}
                    </span>
                    <button className="btn" disabled={busy !== ""} onClick={() => void doRestore(b)}>
                      回滚
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ==================== 启动自动更新提醒模态框 ====================
// 复用设置页同一套后端：download_update_cmd（update-download 进度事件）→ launch_installer_and_exit_cmd
function StartupUpdateModal({ info, onClose }: { info: UpdateInfo; onClose: () => void }) {
  const [downloading, setDownloading] = useState(false);
  const [downPercent, setDownPercent] = useState(0);
  const [downPath, setDownPath] = useState("");
  const [downErr, setDownErr] = useState("");
  const [closingForUpdate, setClosingForUpdate] = useState(false);

  // 监听更新下载进度（与设置页的监听互不影响，各自更新各自状态）
  useEffect(() => {
    const un = listen("update-download", (e) => {
      const p = e.payload as { done?: number | boolean; total?: number; percent?: number; path?: string; launched?: boolean };
      if (typeof p?.done === "boolean" || p?.path) {
        setDownloading(false);
        if (p.path) setDownPath(p.path);
      } else if (typeof p?.percent === "number") {
        setDownPercent(p.percent);
      }
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  const busy = downloading || !!downPath || closingForUpdate;

  return (
    <div className="modal-mask" onClick={busy ? undefined : onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 500 }}>
        <div className="modal-head">
          <h3>发现新版本 v{info.latest}</h3>
          {!busy && (
            <button className="btn tiny" onClick={onClose}><Icon name="x" size={11} /></button>
          )}
        </div>
        <p className="modal-hint">
          当前版本 v{info.current} → 最新版本 v{info.latest}。下载完成后可选择退出并自动运行安装程序。
        </p>
        {info.notes && (
          <div
            style={{
              background: "var(--panel)",
              border: "1px solid var(--border)",
              borderRadius: 6,
              padding: "8px 10px",
              marginBottom: 10,
              fontSize: 12,
              lineHeight: 1.7,
              maxHeight: 140,
              overflowY: "auto",
              whiteSpace: "pre-line",
              color: "var(--text-dim)",
            }}
          >
            {info.notes}
          </div>
        )}

        {!downloading && !downPath && (
          <button
            className="btn primary"
            style={{ width: "100%" }}
            onClick={async () => {
              setDownloading(true);
              setDownPercent(0);
              setDownPath("");
              setDownErr("");
              try {
                const path = await api.downloadUpdate(info.latest);
                setDownPath(path);
              } catch (e) {
                setDownErr(String(e));
                setDownloading(false);
              }
            }}
          >
            <Icon name="download" /> 立即下载 v{info.latest}
          </button>
        )}
        {downloading && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "10px 0" }}>
            <div style={{ flex: 1, height: 6, background: "var(--border)", borderRadius: 3, overflow: "hidden" }}>
              <div style={{ width: `${downPercent}%`, height: "100%", background: "#5b8cff", transition: "width .15s" }} />
            </div>
            <span style={{ color: "var(--text-dim)", width: 44, textAlign: "right" }}>{downPercent}%</span>
          </div>
        )}
        {downErr && <div className="modal-err">{downErr}</div>}
        {downPath && (
          <div>
            <div style={{ color: "var(--ok)", wordBreak: "break-all", fontSize: 12 }}>✅ 已保存：{downPath}</div>
            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
              <button className="btn tiny" onClick={() => api.openPath(downPath)}>
                <Icon name="folder" /> 打开所在文件夹
              </button>
              <button
                className="btn primary"
                disabled={closingForUpdate}
                onClick={async () => {
                  setClosingForUpdate(true);
                  try {
                    await api.launchInstallerAndExit(downPath);
                  } catch (e) {
                    setDownErr(String(e));
                    setClosingForUpdate(false);
                  }
                }}
              >
                {closingForUpdate ? "正在启动安装程序…" : <><Icon name="refresh" /> 关闭程序并更新</>}
              </button>
            </div>
          </div>
        )}

        {!downPath && (
          <div className="modal-actions">
            <button className="btn" onClick={onClose} disabled={closingForUpdate}>暂不更新</button>
          </div>
        )}
      </div>
    </div>
  );
}

function RenameDialog({
  name,
  profilesDir,
  existingNames,
  onClose,
  onConfirm,
}: {
  name: string;
  profilesDir: string;
  /** 同一 profiles 目录下的现有名称（重名校验用） */
  existingNames: string[];
  onClose: () => void;
  onConfirm: (newName: string) => Promise<void>;
}) {
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const trimmed = value.trim();
  const invalid =
    /[<>:"/\\|?*]/.test(trimmed) ||
    trimmed !== value ||
    trimmed.endsWith(".") ||
    trimmed.split(".").some((seg) => seg === "");
  const duplicate = existingNames.some(
    (n) => n.toLowerCase() === trimmed.toLowerCase() && n.toLowerCase() !== name.toLowerCase(),
  );
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\.?$/i.test(trimmed);
  const same = trimmed.toLowerCase() === name.toLowerCase();
  const canSubmit = trimmed.length > 0 && !invalid && !duplicate && !reserved && !same && !busy;
  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setErr("");
    try {
      await onConfirm(trimmed);
    } catch (e) {
      setErr(String(e));
      setBusy(false);
    }
  };
  return (
    <div className="modal-mask" onClick={busy ? undefined : onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 420 }}>
        <div className="modal-head">
          <h3>重命名 Profile</h3>
        </div>
        <div className="modal-hint">
          将「{name}」重命名（目录与 package.json 同步更新，备注与排序自动迁移）。
          <br />
          来源目录：<code>{profilesDir}</code>
        </div>
        <label>
          新名称
          <input
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
            }}
            placeholder="如：dev / test / 0.1.7-rc.2"
          />
        </label>
        {invalid && (
          <div className="ver-err">名称含 Windows 不允许的字符（&lt; &gt; : " / \ | ? *）、首尾空格或结尾点</div>
        )}
        {duplicate && <div className="ver-err">该目录下已存在同名 Profile</div>}
        {reserved && <div className="ver-err">Windows 保留设备名（CON/NUL/COM1…）不能用作 Profile 名</div>}
        {same && !invalid && <div className="ver-err">新名称与当前名称相同</div>}
        {err && <div className="ver-err">{err}</div>}
        <div className="modal-actions">
          <button className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="btn primary" onClick={submit} disabled={!canSubmit}>
            {busy ? "重命名中…" : "确认重命名"}
          </button>
        </div>
      </div>
    </div>
  );
}

function NoteDialog({
  profile,
  profilesDir,
  versions,
  initial,
  onClose,
  onSaved,
}: {
  profile: string;
  profilesDir: string;
  versions: string[];
  initial: ProfileNote | undefined;
  onClose: () => void;
  onSaved: (note: ProfileNote) => void;
}) {
  const [note, setNote] = useState(initial?.note ?? "");
  const [hintVersion, setHintVersion] = useState(initial?.hintVersion ?? "");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  const save = async (clear: boolean) => {
    setSaving(true);
    setErr("");
    try {
      await api.saveProfileNote(profile, profilesDir, clear ? "" : note, clear ? "" : hintVersion);
      onSaved({ note: clear ? "" : note, hintVersion: clear ? "" : hintVersion });
    } catch (e) {
      setErr(String(e));
      setSaving(false);
    }
  };

  return (
    <div className="modal-mask" onClick={() => !saving && onClose()}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 480 }}>
        <div className="modal-head">
          <h3>备注「{profile}」</h3>
          <button className="btn tiny" onClick={onClose} disabled={saving}><Icon name="x" size={11} /></button>
        </div>
        <p className="modal-hint">备注仅作提示，无任何约束；适配版本只用于提醒，不影响实际运行。</p>
        <label>
          备注内容
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            placeholder="如：此 profile 用于日常网页浏览 / 专门跑 CodeX 工作流…"
          />
        </label>
        <label>
          适配版本（提示）
          <select value={hintVersion} onChange={(e) => setHintVersion(e.target.value)}>
            <option value="">（不指定）</option>
            {versions.map((v) => (
              <option key={v} value={v}>{v}</option>
            ))}
          </select>
        </label>
        {err && <div className="error">{err}</div>}
        <div className="modal-actions">
          <button className="btn" onClick={onClose} disabled={saving}>取消</button>
          <button className="btn" onClick={() => save(true)} disabled={saving}>
            清除备注
          </button>
          <button className="btn primary" onClick={() => save(false)} disabled={saving}>
            {saving ? "保存中..." : "保存备注"}
          </button>
        </div>
      </div>
    </div>
  );
}
