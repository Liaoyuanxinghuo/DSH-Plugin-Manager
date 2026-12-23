import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "./App";

// mock Tauri invoke
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

// mock 保存对话框（导出诊断/导出 profile 用）
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn().mockResolvedValue("C:\\diag.zip"),
  open: vi.fn().mockResolvedValue(null),
}));

// mock 事件总线：让 profile-found 流式事件可控（流式渲染回归测试用）
const eventBus = vi.hoisted(() => {
  const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();
  return {
    listeners,
    emit(event: string, payload: unknown) {
      for (const cb of listeners.get(event) ?? []) cb({ payload });
    },
    clear() {
      listeners.clear();
    },
  };
});
vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: (e: { payload: unknown }) => void) => {
    if (!eventBus.listeners.has(event)) eventBus.listeners.set(event, new Set());
    eventBus.listeners.get(event)!.add(cb);
    return Promise.resolve(() => eventBus.listeners.get(event)?.delete(cb));
  },
}));

import { invoke } from "@tauri-apps/api/core";
import { save as mockSave, open as mockOpen } from "@tauri-apps/plugin-dialog";

const mockInvoke = vi.mocked(invoke);

/** 「打开界面」浏览器下拉的默认 mock：默认浏览器 + 两个已安装浏览器 */
const mockBrowsers = [
  {
    id: "",
    name: "Google Chrome（默认）",
    exePath: "",
    icon: "data:image/png;base64,DEFICON",
    isDefault: true,
  },
  {
    id: "c:\\program files\\google\\chrome\\application\\chrome.exe",
    name: "Google Chrome",
    exePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    icon: "data:image/png;base64,CHRICON",
    isDefault: false,
  },
  {
    id: "c:\\program files\\mozilla firefox\\firefox.exe",
    name: "Mozilla Firefox",
    exePath: "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    icon: "data:image/png;base64,FFXICON",
    isDefault: false,
  },
];

/** 官方自带插件 mock：一个基础组合包 + 两条行（一条启用、一条默认停用） */
const mockOfficialPlugins = [
  {
    id: "@deepseek-ai/dsh-base",
    name: "dsh-base",
    bundle: "@deepseek-ai/dsh-base",
    disabled: false,
    builtinDisabled: false,
    kind: "bundle",
    bundleEnabled: true,
    locked: true,
  },
  {
    id: "timer",
    name: "@deepseek-ai/cordis-plugin-timer",
    bundle: "@deepseek-ai/dsh-base",
    disabled: false,
    builtinDisabled: false,
    kind: "row",
    bundleEnabled: true,
    locked: false,
  },
  {
    id: "experimental-x",
    name: "@deepseek-ai/dsh-experimental-x",
    bundle: "@deepseek-ai/dsh-base",
    disabled: true,
    builtinDisabled: true,
    kind: "row",
    bundleEnabled: true,
    locked: false,
  },
];

/** 官方视图 mock：基础包（锁定）+ 一个安装自带但未启用的可选包 */
function mockOfficialWithDisabledBundle(cmd: string) {
  if (cmd === "list_official_plugins") {
    return Promise.resolve([
      {
        id: "@deepseek-ai/dsh-base",
        name: "dsh-base",
        bundle: "@deepseek-ai/dsh-base",
        disabled: false,
        builtinDisabled: false,
        kind: "bundle",
        bundleEnabled: true,
        locked: true,
      },
      {
        id: "timer",
        name: "@deepseek-ai/cordis-plugin-timer",
        bundle: "@deepseek-ai/dsh-base",
        disabled: false,
        builtinDisabled: false,
        kind: "row",
        bundleEnabled: true,
        locked: false,
      },
      {
        id: "@deepseek-ai/dsh-experimental-auto-review",
        name: "dsh-experimental-auto-review",
        bundle: "@deepseek-ai/dsh-experimental-auto-review",
        disabled: true,
        builtinDisabled: false,
        kind: "bundle",
        bundleEnabled: false,
        locked: false,
      },
      {
        id: "auto-review",
        name: "@deepseek-ai/dsh-experimental-auto-review",
        bundle: "@deepseek-ai/dsh-experimental-auto-review",
        disabled: false,
        builtinDisabled: false,
        kind: "row",
        bundleEnabled: false,
        locked: false,
      },
    ]);
  }
  if (
    cmd === "set_official_bundle_enabled_cmd" ||
    cmd === "set_official_plugin_enabled_cmd"
  ) {
    return Promise.resolve(null);
  }
  return mockAllDefault(cmd);
}

function mockAll() {  mockInvoke.mockImplementation((cmd: string) => {
    switch (cmd) {
      case "scan_envs_live":
        // 流式接口：不发射事件，前端 seen 为空时走 scan_envs 兜底
        return Promise.resolve();
      case "scan_envs":
        return Promise.resolve([
          {
            id: "global",
            name: "全局 CLI (dsh 0.1.0-rc.7)",
            source: "globalCli",
            version: "0.1.0-rc.7",
            homeDir: "C:\\Users\\test\\.dsh",
            runCommand: "dsh",
            binPath: "C:\\Users\\test\\AppData\\Roaming\\npm\\dsh.cmd",
            scanProfilesDir: null,
          },
        ]);
      case "list_all_profiles":
        return Promise.resolve([
          {
            name: "web",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\web",
            pluginCount: 3,
            dataSize: 1024 * 1024,
            modified: "2026-09-27 10:00",
            hasPatch: true,
            hasLock: true,
            hasPackage: true,
          },
          {
            name: "headless",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\headless",
            pluginCount: 0,
            dataSize: 0,
            modified: "2026-09-01 08:00",
            hasPatch: false,
            hasLock: false,
            hasPackage: false,
          },
        ]);
      case "list_plugins":
        return Promise.resolve([
          {
            name: "@deepseek-ai/dsh-mcp-client",
            spec: "0.0.1-rc.1",
            isBundle: false,
            compatible: null,
            incompatibleReason: null,
            isDisabled: false,
          },
          {
            name: "@michengai/dsh-codex-ui",
            spec: "^1.1.18",
            isBundle: true,
            compatible: null,
            incompatibleReason: null,
            isDisabled: true,
          },
        ]);
      case "list_official_plugins":
        return Promise.resolve(mockOfficialPlugins);
      case "set_official_plugin_enabled_cmd":
        return Promise.resolve(null);
      case "dsh_status":
        return Promise.resolve({ running: false, process: null, portOpen: false, webReady: false, url: null });
      case "list_browsers_cmd":
        return Promise.resolve(mockBrowsers);
      case "find_orphan_nodes_cmd":
        return Promise.resolve([]);
      case "kill_orphans_cmd":
        return Promise.resolve([]);
      case "list_running_cmd":
        return Promise.resolve([]);
      case "get_env_paths":
        return Promise.resolve({
          homeDir: "C:\\Users\\test\\.dsh",
          profileDir: "C:\\Users\\test\\.dsh\\profiles\\web",
          profilesDir: "C:\\Users\\test\\.dsh\\profiles",
          sessionsDir: "C:\\Users\\test\\.dsh\\sessions",
          logsDir: "C:\\Users\\test\\.dsh\\logs",
          binPath: "C:\\Users\\test\\AppData\\Roaming\\npm\\dsh.cmd",
        });
      case "get_env":
        return Promise.resolve(null);
      case "check_portable_runtime_cmd":
        return Promise.resolve(true);
      case "check_portable_git_cmd":
        return Promise.resolve("system");
      case "init_portable_runtime_cmd":
        return Promise.resolve("便携运行时已就绪");
      case "list_scan_dirs":
        return Promise.resolve([]);
      case "list_profiles_from_dir":
        return Promise.resolve([]);
      case "get_official_desktop_status_cmd":
        return Promise.resolve({ running: false, pid: null, exePath: "C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe" });
      case "start_official_desktop_cmd":
        return Promise.resolve(12345);
      case "stop_official_desktop_cmd":
        return Promise.resolve(null);
      default:
        return Promise.resolve(null);
    }
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // mockReset: true 会清掉 vi.mock 工厂设置的实现，需重新设置
  vi.mocked(mockSave).mockResolvedValue("C:\\diag.zip");
  vi.mocked(mockOpen).mockResolvedValue(null);
  localStorage.removeItem("dshpm-browser");
  localStorage.removeItem("dshpm-plugin-scope-v2");
  // 应用默认进入官方桌面端；CLI 相关既有用例显式从 CLI 工作区开始
  localStorage.setItem("dshpm-workspace-mode", "cli");
  mockAll();
});

describe("App 主界面", () => {
  it("扫本体按钮点击直接打开目录选择，不弹教学框", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("扫本体")).toBeInTheDocument();
    });
    await user.click(screen.getByText("扫本体"));
    // 不应出现教学弹窗文案
    expect(screen.queryByText(/扫描 DSH 本体/)).not.toBeInTheDocument();
    expect(screen.queryByText(/什么时候需要用它/)).not.toBeInTheDocument();
  });

  it("DSH 环境问号按钮显示使用说明", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("DSH 环境")).toBeInTheDocument();
    });
    await user.click(screen.getAllByText("?")[0]);
    await waitFor(() => {
      expect(screen.getByText("DSH 环境（左栏）使用说明")).toBeInTheDocument();
    });
    expect(screen.getByText(/任意环境 × 任意 profile 可自由组合/)).toBeInTheDocument();
    await user.click(screen.getByText("知道了"));
    expect(screen.queryByText("DSH 环境（左栏）使用说明")).not.toBeInTheDocument();
  });

  it("Profiles 问号按钮显示使用说明", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("Profiles")).toBeInTheDocument();
    });
    await user.click(screen.getAllByText("?")[1]);
    await waitFor(() => {
      expect(screen.getByText("Profiles（中栏）使用说明")).toBeInTheDocument();
    });
    expect(screen.getByText(/不绑定任何 DSH 版本/)).toBeInTheDocument();
  });

  it("渲染标题与环境列表", async () => {
    render(<App />);
    expect(screen.getByText("DSH Manager")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText(/全局 CLI/)).toBeInTheDocument();
    });
  });

  it("渲染 profile 列表并默认选中第一个", async () => {
    render(<App />);
    await waitFor(() => {
      // web 出现在 profile 列表和标题两处，用 getAllByText
      expect(screen.getAllByText("web").length).toBeGreaterThan(0);
      expect(screen.getByText("headless")).toBeInTheDocument();
    });
    // 默认选中 web profile，显示其插件
    await waitFor(() => {
      expect(screen.getByText(/已安装插件/)).toBeInTheDocument();
      expect(screen.getByText("@michengai/dsh-codex-ui")).toBeInTheDocument();
    });
  });

  it("点击刷新会立刻重扫 Profiles 并与新增/删除同步", async () => {
    let listCalls = 0;
    const web = {
      name: "web",
      profilesDir: "C:\\Users\\test\\.dsh\\profiles",
      path: "C:\\Users\\test\\.dsh\\profiles\\web",
      pluginCount: 1,
      dataSize: 0,
      modified: "",
      hasPatch: false,
      hasLock: false,
      hasPackage: true,
    };
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        listCalls += 1;
        // 第一次：只有 web；刷新后：多出 newone（模拟外部新建）
        if (listCalls === 1) return Promise.resolve([web]);
        return Promise.resolve([
          web,
          { ...web, name: "newone", path: "C:\\Users\\test\\.dsh\\profiles\\newone" },
        ]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByText("web").length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("newone")).toBeNull();
    await user.click(screen.getByText("刷新"));
    // 刷新后 list_all_profiles 再次拉取，新增 profile 出现在列表
    await waitFor(() => {
      expect(screen.getByText("newone")).toBeInTheDocument();
    });
    expect(listCalls).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/已刷新/)).toBeInTheDocument();
  });

  it("文件系统快捷入口显示「当前 Profile 目录」并点击调用 open_path", async () => {
    const user = userEvent.setup();
    render(<App />);
    // 按钮文本经 Icon 组件渲染，用纯文本匹配
    await waitFor(() => {
      expect(screen.getByText(/当前 Profile 目录/)).toBeInTheDocument();
    });
    await user.click(screen.getByText(/当前 Profile 目录/));
    expect(mockInvoke).toHaveBeenCalledWith("open_path", {
      path: "C:\\Users\\test\\.dsh\\profiles\\web",
    });
  });

  it("显示启动按钮与文件入口", async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("启动 DSH")).toBeInTheDocument();
    });
    // 文件入口依赖异步的 get_env_paths，单独等待
    await waitFor(() => {
      expect(screen.getByText(/DSH_HOME/)).toBeInTheDocument();
    });
    expect(screen.getByText(/Profiles 目录/)).toBeInTheDocument();
  });

  it("运行中的 profile 隐藏删除按钮，停止后恢复显示", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          { envId: "global", profile: "web", profilesDir: "C:\\Users\\test\\.dsh\\profiles", pid: 123, port: 3080, startedAt: "2026-09-27 12:00" },
        ]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    await screen.findByText("停止");
    // 运行中：删除按钮隐藏（mock 只有一个 profile，唯一删除按钮应不存在）
    expect(screen.queryByText("删除")).not.toBeInTheDocument();
    // 进程退出 → 删除按钮恢复
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") return Promise.resolve([]);
      return mockAllDefault(cmd);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 3100));
    });
    expect(screen.getByText("删除")).toBeInTheDocument();
  });

  it("进程退出后，重启按钮自动变回启动按钮", async () => {
    // 初始：web 实例运行中 → 显示「重启」
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          { envId: "global", profile: "web", profilesDir: "C:\\Users\\test\\.dsh\\profiles", pid: 123, port: 3080, startedAt: "2026-09-27 12:00" },
        ]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    await screen.findByText("重启 DSH");
    // 进程退出（后端 list_running 清理死进程返回空）→ 等一个轮询周期后按钮变回「启动」
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") return Promise.resolve([]);
      return mockAllDefault(cmd);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 3100));
    });
    expect(screen.getByText("启动 DSH")).toBeInTheDocument();
  });
  it("认领实例（放生找回）：显示「认领」标记，按钮状态对应为运行中", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profile: "web",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            pid: 123,
            port: 3080,
            startedAt: "2026-09-27 12:00",
            adopted: true,
          },
        ]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    // 中栏「● :端口」胶囊要等 listRunning 异步结果落地才渲染（右栏停止按钮恒在，不能作为就绪信号）
    expect(await screen.findByText("● :3080")).toBeInTheDocument();
    // 认领标记只在右栏状态胶囊体现；中栏胶囊保持简洁的 `● :端口` 样式
    expect(screen.queryByText(/·认领/)).not.toBeInTheDocument();
    expect(await screen.findByText(/运行中（认领）/)).toBeInTheDocument();
    // 状态对应：不显示启动按钮，显示重启与停止（可直接接管操作）
    expect(await screen.findByText("重启 DSH")).toBeInTheDocument();
    expect(screen.queryByText("启动 DSH")).not.toBeInTheDocument();
  });

  it("连点「启动」只调用一次 start_dsh_cmd（防重复拉起）", async () => {
    let startCalls = 0;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "start_dsh_cmd") {
        startCalls += 1;
        return new Promise(() => {}); // 启动进行中：不返回
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    const btn = await screen.findByText("启动 DSH");
    await act(async () => {
      btn.click();
      btn.click();
      btn.click();
    });
    expect(startCalls).toBe(1);
  });

  it("点中栏「启动」同时把该 profile 切为当前选中", async () => {
    let startedProfile = "";
    mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "start_dsh_cmd") {
        startedProfile = (args as { profile?: string })?.profile ?? "";
        return new Promise(() => {}); // 启动进行中：不返回
      }
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          {
            name: "web",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\web",
            pluginCount: 1,
            dataSize: 0,
            modified: "",
            hasPatch: false,
            hasLock: false,
            hasPackage: true,
          },
          {
            name: "headless",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\headless",
            pluginCount: 0,
            dataSize: 0,
            modified: "",
            hasPatch: false,
            hasLock: false,
            hasPackage: false,
          },
        ]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    // 默认选中 web（第一个）；点 headless 那一行的启动按钮（中栏按列表顺序渲染）
    const startBtns = await screen.findAllByText("启动");
    expect(startBtns).toHaveLength(2);
    await act(async () => {
      startBtns[1].click();
    });
    // 启动的是 headless
    expect(startedProfile).toBe("headless");
    // 选中项已切到 headless（右侧详情跟着切过去）
    expect(document.querySelector(".profile-item.active")?.textContent).toContain("headless");
    // 清理选中态：避免泄漏到后续用例（其它用例依赖默认选中 web）
    localStorage.removeItem("dshpm-sel-profile");
    localStorage.removeItem("dshpm-sel-profile-dir");
  });

  it("点「导出」立即弹出弹窗（node_modules 体积后台算，不阻塞弹窗）", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "profile_node_modules_size") {
        // 体积永远算不完：模拟 3.3 万文件 / 693MB 需要十几秒的磁盘递归
        return new Promise(() => {});
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByText("web").length).toBeGreaterThan(0);
    });
    await user.click(screen.getByText("导出"));
    // 关键回归：体积还没算完，弹窗也必须已经出现
    expect(await screen.findByText(/导出 Profile「web」/)).toBeInTheDocument();
    expect(screen.getByText("计算中…")).toBeInTheDocument();
  });

  it("CLI/Web 工作区：desktop 不出现在中栏 Profile 列表（归官方桌面端工作区）", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          {
            name: "web",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\web",
            pluginCount: 3,
            dataSize: 1024,
            modified: "2026-09-27 10:00",
            hasPatch: true,
            hasLock: true,
            hasPackage: true,
          },
          {
            name: "desktop",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\desktop",
            pluginCount: 1,
            dataSize: 2048,
            modified: "2026-09-27 10:00",
            hasPatch: true,
            hasLock: true,
            hasPackage: true,
          },
        ]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    // 中栏只剩 web 一行，desktop 被过滤掉
    await screen.findByText("web");
    expect(document.querySelectorAll(".profile-item")).toHaveLength(1);
    expect(screen.queryByText("desktop")).not.toBeInTheDocument();
    expect(screen.queryByText("选中")).not.toBeInTheDocument();
    // 左上角工作区切换存在
    expect(screen.getByRole("tab", { name: "CLI / Web" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "官方桌面端" })).toBeInTheDocument();
    // 清理选中态：避免泄漏到后续用例
    localStorage.removeItem("dshpm-sel-profile");
    localStorage.removeItem("dshpm-sel-profile-dir");
  });


  it("启动就绪后不再自动打开浏览器，点「打开界面」才打开带 token 的地址", async () => {
    mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "start_dsh_cmd") {
        return Promise.resolve({
          success: true,
          pid: 12345,
          message: "已启动",
          port: (args as Record<string, unknown>)?.port ?? 3080,
          url: "http://127.0.0.1:3080/?token=abc",
        });
      }
      if (cmd === "dsh_status") {
        return Promise.resolve({ running: true, process: null, portOpen: true, webReady: true, url: "http://127.0.0.1:3080/?token=abc" });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      // profile 名会同时出现在中栏列表与右栏标题，用 getAllByText 避免歧义
      expect(screen.getAllByText("web").length).toBeGreaterThan(0);
    });
    await user.click(screen.getByText("启动 DSH"));
    // 启动就绪后（portOpen=true）不应自动调用 open_url_cmd
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_dsh_cmd", expect.anything());
    });
    // 轮询周期内 open_url_cmd 一次都不能被自动调用
    await new Promise((res) => setTimeout(res, 3500));
    const autoCalls = mockInvoke.mock.calls.filter((c) => c[0] === "open_url_cmd");
    expect(autoCalls).toHaveLength(0);
  });

  it("点击「打开界面」调用 open_dsh_web_cmd（后端实时提取带 token 地址）", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "web",
            pid: 999,
            port: 3080,
            startedAt: "",
            url: "http://127.0.0.1:3080/?token=abc",
            logPath: "C:\\Users\\test\\AppData\\Local\\Temp\\dshpm-run-web-1.log",
          },
        ]);
      }
      if (cmd === "open_dsh_web_cmd") {
        return Promise.resolve("已在浏览器打开 DSH 界面");
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("打开界面")).toBeInTheDocument();
    });
    await user.click(screen.getByText("打开界面"));
    expect(mockInvoke).toHaveBeenCalledWith("open_dsh_web_cmd", {
      envId: "global",
      profile: "web",
      profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      browserExe: "",
    });
    // 后端返回的提示原样展示
    await waitFor(() => {
      expect(screen.getByText(/已在浏览器打开 DSH 界面/)).toBeInTheDocument();
    });
  });

  it("token 未就绪时打开界面走自动登录，显示后端提示", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "web",
            pid: 999,
            port: 3080,
            startedAt: "",
            url: "http://127.0.0.1:3080",
            logPath: "C:\\Users\\test\\AppData\\Local\\Temp\\dshpm-run-web-1.log",
          },
        ]);
      }
      if (cmd === "open_dsh_web_cmd") {
        return Promise.resolve("已在浏览器打开 DSH 界面（免 token 登录）");
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("打开界面")).toBeInTheDocument();
    });
    await user.click(screen.getByText("打开界面"));
    await waitFor(() => {
      expect(screen.getByText(/已在浏览器打开 DSH 界面（免 token 登录）/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/打开浏览器失败/)).not.toBeInTheDocument();
  });

  it("浏览器下拉以图标列出默认浏览器与已安装浏览器", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "web",
            pid: 999,
            port: 3080,
            startedAt: "",
            url: "http://127.0.0.1:3080/?token=abc",
            logPath: "C:\\Users\\test\\AppData\\Local\\Temp\\dshpm-run-web-1.log",
          },
        ]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("打开界面")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("选择打开界面用的浏览器"));
    // 默认浏览器在首位，其后是已安装浏览器（名称只在悬停提示/无障碍标签，不显示）
    expect(screen.getByRole("option", { name: /Google Chrome（默认）/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Google Chrome$/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Mozilla Firefox/ })).toBeInTheDocument();
    expect(screen.queryByText(/Google Chrome/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Mozilla Firefox/)).not.toBeInTheDocument();
    // 图标以 img 形式展示（触发钮 + 菜单项）
    const icons = document.querySelectorAll("img.browser-ico");
    expect(icons.length).toBeGreaterThanOrEqual(3);
  });

  it("选择浏览器后打开界面带上该浏览器，并全局记忆", async () => {
    localStorage.removeItem("dshpm-browser");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "web",
            pid: 999,
            port: 3080,
            startedAt: "",
            url: "http://127.0.0.1:3080/?token=abc",
            logPath: "C:\\Users\\test\\AppData\\Local\\Temp\\dshpm-run-web-1.log",
          },
        ]);
      }
      if (cmd === "open_dsh_web_cmd") {
        return Promise.resolve("已在浏览器打开 DSH 界面");
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("打开界面")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("选择打开界面用的浏览器"));
    await user.click(screen.getByRole("option", { name: /Mozilla Firefox/ }));
    // 选择写入全局记忆（与 DSH/Profile 无关的单一键）
    expect(localStorage.getItem("dshpm-browser")).toBe("c:\\program files\\mozilla firefox\\firefox.exe");
    await user.click(screen.getByText("打开界面"));
    expect(mockInvoke).toHaveBeenCalledWith("open_dsh_web_cmd", {
      envId: "global",
      profile: "web",
      profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      browserExe: "c:\\program files\\mozilla firefox\\firefox.exe",
    });
    localStorage.removeItem("dshpm-browser");
  });

  it("浏览器选择全局记忆：从 localStorage 恢复，切换 Profile 后仍生效", async () => {
    localStorage.setItem("dshpm-browser", "c:\\program files\\mozilla firefox\\firefox.exe");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          {
            name: "web",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\web",
            pluginCount: 1,
            dataSize: 0,
            modified: "",
            hasPatch: false,
            hasLock: false,
            hasPackage: true,
          },
          {
            name: "headless",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\headless",
            pluginCount: 0,
            dataSize: 0,
            modified: "",
            hasPatch: false,
            hasLock: false,
            hasPackage: true,
          },
        ]);
      }
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "web",
            pid: 999,
            port: 3080,
            startedAt: "",
            url: "http://127.0.0.1:3080/?token=abc",
            logPath: "C:\\Users\\test\\AppData\\Local\\Temp\\dshpm-run-web-1.log",
          },
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "headless",
            pid: 888,
            port: 3081,
            startedAt: "",
            url: "http://127.0.0.1:3081/?token=def",
            logPath: "C:\\Users\\test\\AppData\\Local\\Temp\\dshpm-run-headless-1.log",
          },
        ]);
      }
      if (cmd === "open_dsh_web_cmd") {
        return Promise.resolve("已在浏览器打开 DSH 界面");
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    // 恢复记忆：触发钮显示上次选的 Firefox
    await waitFor(() => {
      expect(screen.getByTitle(/打开界面用：Mozilla Firefox/)).toBeInTheDocument();
    });
    await user.click(screen.getByText("打开界面"));
    expect(mockInvoke).toHaveBeenCalledWith("open_dsh_web_cmd", {
      envId: "global",
      profile: "web",
      profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      browserExe: "c:\\program files\\mozilla firefox\\firefox.exe",
    });
    // 切到 headless profile：浏览器选择不变（全局记忆与 Profile 无关）
    await user.click(screen.getByText("headless"));
    await waitFor(() => {
      expect(screen.getByTitle(/打开界面用：Mozilla Firefox/)).toBeInTheDocument();
    });
    await user.click(screen.getByText("打开界面"));
    expect(mockInvoke).toHaveBeenCalledWith("open_dsh_web_cmd", {
      envId: "global",
      profile: "headless",
      profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      browserExe: "c:\\program files\\mozilla firefox\\firefox.exe",
    });
    localStorage.removeItem("dshpm-browser");
  });

  it("记忆的浏览器已不在列表时回退默认浏览器", async () => {
    localStorage.setItem("dshpm-browser", "c:\\no-such\\uninstalled.exe");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "web",
            pid: 999,
            port: 3080,
            startedAt: "",
            url: "http://127.0.0.1:3080/?token=abc",
            logPath: "C:\\Users\\test\\AppData\\Local\\Temp\\dshpm-run-web-1.log",
          },
        ]);
      }
      if (cmd === "open_dsh_web_cmd") {
        return Promise.resolve("已在浏览器打开 DSH 界面");
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTitle(/打开界面用：Google Chrome（默认）/)).toBeInTheDocument();
    });
    await user.click(screen.getByText("打开界面"));
    expect(mockInvoke).toHaveBeenCalledWith("open_dsh_web_cmd", {
      envId: "global",
      profile: "web",
      profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      browserExe: "",
    });
    await waitFor(() => {
      expect(localStorage.getItem("dshpm-browser")).toBe("");
    });
    localStorage.removeItem("dshpm-browser");
  });

  it("左栏 DSH 条目显示运行角标：绿点+数量，悬停显示实例详情", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "web",
            pid: 1,
            port: 3080,
            startedAt: "",
            url: "",
            logPath: "C:\\t\\a.log",
          },
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "headless",
            pid: 2,
            port: 3081,
            startedAt: "",
            url: "",
            logPath: "C:\\t\\b.log",
          },
        ]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    // 多实例：绿点 + 数量角标
    await waitFor(() => {
      expect(screen.getByRole("img", { name: /运行中 2 个实例/ })).toBeInTheDocument();
    });
    const pill = screen.getByRole("img", { name: /运行中 2 个实例/ });
    expect(pill.textContent).toContain("2");
    expect(pill.className).toContain("env-run-pill");
    // 悬停详情：逐个实例 profile@端口（自定义提示 data-tip，弹出无系统延迟）
    const tip = pill.getAttribute("data-tip") ?? "";
    expect(tip).toContain("web@3080");
    expect(tip).toContain("headless@3081");
    expect(pill.getAttribute("aria-label")).toContain("web@3080");
  });

  it("单实例只亮绿点不带数量；无实例不显示角标", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "web",
            pid: 1,
            port: 3080,
            startedAt: "",
            url: "",
            logPath: "C:\\t\\a.log",
          },
        ]);
      }
      return mockAllDefault(cmd);
    });
    const { unmount } = render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("img", { name: /运行中 1 个实例/ })).toBeInTheDocument();
    });
    const pill = screen.getByRole("img", { name: /运行中 1 个实例/ });
    expect(pill.textContent?.trim()).toBe("●");
    unmount();

    // 无实例：无角标
    mockInvoke.mockImplementation((cmd: string) => mockAllDefault(cmd));
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/全局 CLI/)).toBeInTheDocument();
    });
    expect(screen.queryByRole("img", { name: /运行中/ })).not.toBeInTheDocument();
  });

  it("点击运行角标是纯展示：仍只是选中该 DSH 环境", async () => {
    const env2 = {
      id: "manual1",
      name: "手动 DSH",
      source: "manual",
      version: "0.2.0",
      homeDir: "C:\\Users\\test\\.dsh2",
      runCommand: "dsh2",
      binPath: null,
      scanProfilesDir: null,
    };
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "scan_envs") {
        return Promise.resolve([
          {
            id: "global",
            name: "全局 CLI (dsh 0.1.0-rc.7)",
            source: "globalCli",
            version: "0.1.0-rc.7",
            homeDir: "C:\\Users\\test\\.dsh",
            runCommand: "dsh",
            binPath: "C:\\Users\\test\\AppData\\Roaming\\npm\\dsh.cmd",
            scanProfilesDir: null,
          },
          env2,
        ]);
      }
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "manual1",
            profilesDir: "C:\\Users\\test\\.dsh2\\profiles",
            profile: "web",
            pid: 1,
            port: 3090,
            startedAt: "",
            url: "",
            logPath: "C:\\t\\a.log",
          },
        ]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("img", { name: /运行中 1 个实例/ })).toBeInTheDocument();
    });
    // 点击角标 = 点击条目本身：选中该环境，不跳转 profile
    await user.click(screen.getByRole("img", { name: /运行中 1 个实例/ }));
    await waitFor(() => {
      expect(screen.getByText(/手动 DSH/).closest(".env-item")?.className).toContain("active");
    });
  });

  it("按 F12 / Ctrl+Shift+I 调用 toggle_devtools 切换调试面板", async () => {
    mockInvoke.mockImplementation((cmd: string) => mockAllDefault(cmd));
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("DSH Manager")).toBeInTheDocument();
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: "F12" });
    });
    expect(mockInvoke).toHaveBeenCalledWith("toggle_devtools");
    mockInvoke.mockClear();
    await act(async () => {
      fireEvent.keyDown(window, { key: "I", ctrlKey: true, shiftKey: true });
    });
    expect(mockInvoke).toHaveBeenCalledWith("toggle_devtools");
    mockInvoke.mockClear();
    // 普通按键不应触发
    await act(async () => {
      fireEvent.keyDown(window, { key: "a" });
    });
    expect(mockInvoke).not.toHaveBeenCalledWith("toggle_devtools");
  });

  it("安装插件对话框明确展示目标：当前环境版本 × profile 及来源目录", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          { name: "web", profilesDir: "C:\\Users\\test\\.dsh\\profiles", path: "C:\\Users\\test\\.dsh\\profiles\\web", pluginCount: 1, dataSize: 0, modified: "", hasPatch: false, hasLock: false, hasPackage: true },
        ]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/当前 Profile 目录/)).toBeInTheDocument();
    });
    // 插件列表卡片的安装按钮（注意排除"已安装插件（N）"标题，用精确按钮文本）
    const installBtn = screen.getByText("安装插件");
    await user.click(installBtn);
    // env.name 含半角括号（如 "全局 CLI (dsh 0.1.0-rc.7)"），目标条追加全角括号版本信息
    await waitFor(() => {
      expect(screen.getByText(/目标 全局 CLI/)).toBeInTheDocument();
    });
    expect(screen.getByText(/× web/)).toBeInTheDocument();
    expect(screen.getByText(/dsh 0.1.0-rc.7）/)).toBeInTheDocument();
    // 切到"本地导入" tab，安装按钮明确标注目标组合
    await user.click(screen.getByRole("tab", { name: "本地导入" }));
    expect(screen.getByText(/安装到 全局 CLI.* × web/)).toBeInTheDocument();
  });

  it("记住的 profile 不在当前合并列表时静默跳过插件加载，不报不存在", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        // 空的 profile 列表：上次记住的 profile 来源目录未扫到
        return Promise.resolve([]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    await waitFor(() => {
      expect(
        mockInvoke.mock.calls.some((c) => c[0] === "list_all_profiles"),
      ).toBe(true);
    });
    // 不应调用 list_plugins，也不应显示错误
    const pluginCalls = mockInvoke.mock.calls.filter((c) => c[0] === "list_plugins");
    expect(pluginCalls).toHaveLength(0);
    expect(screen.queryByText(/不存在/)).not.toBeInTheDocument();
  });

  it("点击启动按钮会调用 start_dsh_cmd", async () => {
    // 启动命令 mock：返回成功
    mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
      const a = (args ?? {}) as Record<string, unknown>;
      if (cmd === "start_dsh_cmd") {
        return Promise.resolve({
          success: true,
          pid: 12345,
          message: "已启动",
          port: a.port ?? 3080,
          url: "http://localhost:3080",
        });
      }
      if (cmd === "dsh_status") {
        return Promise.resolve({ running: true, process: null, portOpen: true, webReady: true, url: "http://127.0.0.1:3080/?token=t" });
      }
      return mockAllDefault(cmd);
    });

    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("启动 DSH")).toBeInTheDocument();
    });
    await user.click(screen.getByText("启动 DSH"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_dsh_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      });
    });
  });
});

describe("M3 插件管理", () => {
  it("点击跨来源目录的 profile 后，插件加载携带该 profile 的来源目录（竞态回归）", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          { name: "web", profilesDir: "C:\\Users\\test\\.dsh\\profiles", path: "C:\\Users\\test\\.dsh\\profiles\\web", pluginCount: 1, dataSize: 0, modified: "", hasPatch: false, hasLock: false, hasPackage: true },
          { name: "harness-p", profilesDir: "C:\\Users\\test\\.dsh-packs\\hp\\profiles", path: "C:\\Users\\test\\.dsh-packs\\hp\\profiles\\harness-p", pluginCount: 2, dataSize: 0, modified: "", hasPatch: false, hasLock: false, hasPackage: true },
        ]);
      }
      if (cmd === "list_plugins") {
        return Promise.resolve([]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("harness-p")).toBeInTheDocument();
    });
    await user.click(screen.getByText("harness-p"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("list_plugins", {
        envId: "global",
        profile: "harness-p",
        profilesDirStr: "C:\\Users\\test\\.dsh-packs\\hp\\profiles",
      });
    });
  });

  it("插件行渲染拉杆开关，停用插件显示已停用标签", async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("@michengai/dsh-codex-ui")).toBeInTheDocument();
    });
    // 两个插件各有一个开关；codex-ui 停用 → 开关无 on 类
    const switches = screen.getAllByRole("switch");
    expect(switches.length).toBe(2);
    expect(switches[0].getAttribute("aria-checked")).toBe("true");
    expect(switches[1].getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("已停用")).toBeInTheDocument();
  });

  it("点击开关调用 set_plugin_enabled_cmd 并刷新列表", async () => {
    mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
      const a = (args ?? {}) as Record<string, unknown>;
      if (cmd === "set_plugin_enabled_cmd") {
        return Promise.resolve(a.enabled ? [] : ["dsh-mcp-client"]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByRole("switch").length).toBe(2);
    });
    // 点击第一个（启用中的 mcp-client）开关 → 停用
    await user.click(screen.getAllByRole("switch")[0]);
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_plugin_enabled_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
        packageName: "@deepseek-ai/dsh-mcp-client",
        enabled: false,
      });
    });
  });

  it("插件搜索框过滤列表", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByRole("switch").length).toBeGreaterThan(0);
    });
    const search = screen.getByPlaceholderText(/搜索插件/);
    await user.type(search, "mcp-client");
    await waitFor(() => {
      // 只剩 mcp-client 一行（mock 列表里 2 个插件）
      expect(screen.getAllByRole("switch").length).toBe(1);
    });
    expect(screen.getByText("@deepseek-ai/dsh-mcp-client")).toBeInTheDocument();
    // 清空恢复
    await user.clear(search);
    await waitFor(() => {
      expect(screen.getAllByRole("switch").length).toBe(2);
    });
  });

  it("插件搜索无匹配时显示空态", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByRole("switch").length).toBeGreaterThan(0);
    });
    await user.type(screen.getByPlaceholderText(/搜索插件/), "zzzz-no-match");
    await waitFor(() => {
      expect(screen.getByText(/没有匹配/)).toBeInTheDocument();
    });
  });

  it("点击卸载弹出确认框，确认后调用 remove_plugin_cmd", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "remove_plugin_cmd") {
        return Promise.resolve({ success: true, exitCode: 0, summary: "ok" });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByText("卸载").length).toBeGreaterThan(0);
    });
    await user.click(screen.getAllByText("卸载")[0]);
    await waitFor(() => {
      expect(screen.getByText(/卸载插件/)).toBeInTheDocument();
    });
    await user.click(screen.getByText("确认卸载"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("remove_plugin_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
        name: "@deepseek-ai/dsh-mcp-client",
      });
    });
  });

  it("检查更新按钮调用 check_updates_cmd 并显示新版提示", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "check_updates_cmd") {
        return Promise.resolve([
          {
            name: "@deepseek-ai/dsh-mcp-client",
            current: "0.0.1-rc.1",
            latest: "0.1.0-rc.2",
            updatable: true,
            error: null,
          },
          {
            name: "@michengai/dsh-codex-ui",
            current: "^1.1.18",
            latest: "1.1.18",
            updatable: false,
            error: null,
          },
        ]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    // 先等 env/profile 就绪（点击时按钮才可点；防止扫描竞态把点击吞掉）
    await waitFor(() => {
      expect(screen.getByText("web")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByText("检查更新")).toBeInTheDocument();
    });
    await user.click(screen.getByText("检查更新"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("check_updates_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      });
    });
    await waitFor(() => {
      expect(screen.getByText(/新版 0\.1\.0-rc\.2/)).toBeInTheDocument();
    });
  });
});

describe("新建/删除 Profile", () => {
  it("点击新建弹出表单，选择 profiles 目录后调用 create_profile_cmd 并选中新 profile", async () => {
    const profilesDir = "C:\\Users\\test\\.dsh\\profiles";
    vi.mocked(mockOpen).mockResolvedValue(profilesDir);
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "create_profile_cmd") {
        return Promise.resolve({ name: "dev", path: "C:\\Users\\test\\.dsh\\profiles\\dev" });
      }
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          { name: "dev", profilesDir, path: "", pluginCount: 0, dataSize: 0, modified: "", hasPatch: false, hasLock: false, hasPackage: true },
        ]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("新建")).toBeInTheDocument();
    });
    await user.click(screen.getByText("新建"));
    await waitFor(() => {
      expect(screen.getByText("新建 Profile")).toBeInTheDocument();
    });
    await user.click(screen.getByText("选择目录"));
    await waitFor(() => {
      expect(screen.getByDisplayValue(profilesDir)).toBeInTheDocument();
    });
    await user.type(screen.getByPlaceholderText("如：dev / test / 0.1.7-rc.2"), "dev");
    await user.click(screen.getByText("创建"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("create_profile_cmd", {
        envId: "global",
        name: "dev",
        profilesDirStr: profilesDir,
      });
    });
    await waitFor(() => {
      expect(screen.getByText(/已创建 profile/)).toBeInTheDocument();
    });
  });

  it("新建表单校验非法字符", async () => {
    const profilesDir = "C:\\Users\\test\\.dsh\\profiles";
    vi.mocked(mockOpen).mockResolvedValue(profilesDir);
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("新建")).toBeInTheDocument();
    });
    await user.click(screen.getByText("新建"));
    await user.click(screen.getByText("选择目录"));
    await waitFor(() => {
      expect(screen.getByDisplayValue(profilesDir)).toBeInTheDocument();
    });
    await user.type(screen.getByPlaceholderText("如：dev / test / 0.1.7-rc.2"), "a/b");
    await user.click(screen.getByText("创建"));
    await waitFor(() => {
      expect(screen.getByText(/不能包含/)).toBeInTheDocument();
    });
    expect(mockInvoke).not.toHaveBeenCalledWith("create_profile_cmd", expect.anything());
  });

  it("新建时选到非 profiles 目录须重新选择", async () => {
    vi.mocked(mockOpen).mockResolvedValue("C:\\Users\\test\\Downloads");
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("新建")).toBeInTheDocument();
    });
    await user.click(screen.getByText("新建"));
    await user.click(screen.getByText("选择目录"));
    await waitFor(() => {
      expect(screen.getByText(/不是 profiles 文件夹/)).toBeInTheDocument();
    });
    expect(screen.getByText("创建")).toBeDisabled();
    expect(mockInvoke).not.toHaveBeenCalledWith("create_profile_cmd", expect.anything());
  });

  it("新建表单默认预填当前选中 profile 所在的 profiles 目录，可直接创建", async () => {
    localStorage.removeItem("dshpm-sel-profile");
    localStorage.removeItem("dshpm-sel-profile-dir");
    const packDir = "C:\\Users\\test\\.dsh-packs\\pack-a\\profiles";
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          {
            name: "alpha",
            profilesDir: packDir,
            path: `${packDir}\\alpha`,
            pluginCount: 0,
            dataSize: 0,
            modified: "",
            hasPatch: false,
            hasLock: false,
            hasPackage: true,
          },
        ]);
      }
      if (cmd === "create_profile_cmd") {
        return Promise.resolve({ name: "beta", path: `${packDir}\\beta` });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("新建")).toBeInTheDocument();
    });
    await user.click(screen.getByText("新建"));
    await waitFor(() => {
      expect(screen.getByText("新建 Profile")).toBeInTheDocument();
    });
    // 不点「选择目录」即已预填当前 profile 的来源目录（而非官方默认 ~/.dsh/profiles）
    await waitFor(() => {
      expect(screen.getByDisplayValue(packDir)).toBeInTheDocument();
    });
    await user.type(screen.getByPlaceholderText("如：dev / test / 0.1.7-rc.2"), "beta");
    await user.click(screen.getByText("创建"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("create_profile_cmd", {
        envId: "global",
        name: "beta",
        profilesDirStr: packDir,
      });
    });
  });

  it("未选中 profile 时新建表单默认预填官方默认 DSH_HOME 的 profiles 目录", async () => {
    localStorage.removeItem("dshpm-sel-profile");
    localStorage.removeItem("dshpm-sel-profile-dir");
    const defDir = "C:\\Users\\test\\.dsh\\profiles";
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") return Promise.resolve([]);
      if (cmd === "get_env_paths") {
        return Promise.resolve({
          homeDir: "C:\\Users\\test\\.dsh",
          profileDir: null,
          profilesDir: defDir,
          defaultProfilesDir: defDir,
          sessionsDir: "C:\\Users\\test\\.dsh\\sessions",
          logsDir: "C:\\Users\\test\\.dsh\\logs",
          binPath: null,
        });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("新建")).toBeInTheDocument();
    });
    await user.click(screen.getByText("新建"));
    await waitFor(() => {
      expect(screen.getByText("新建 Profile")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByDisplayValue(defDir)).toBeInTheDocument();
    });
  });

  it("点击删除弹出确认框，确认后调用 delete_profile_cmd", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "delete_profile_cmd") {
        return Promise.resolve(null);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByText("删除").length).toBeGreaterThan(0);
    });
    await user.click(screen.getAllByText("删除")[0]);
    await waitFor(() => {
      expect(screen.getByText(/删除 profile/)).toBeInTheDocument();
    });
    await user.click(screen.getByText("确认删除"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("delete_profile_cmd", {
        envId: "global",
        name: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      });
    });
  });

  it("删除非选中项时，profilesDir 用该项自己的来源（回归：勿传空/选中项目录）", async () => {
    const dirA = "C:\\Users\\test\\.dsh\\profiles";
    const dirB = "C:\\scan\\other\\profiles";
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          {
            name: "web",
            profilesDir: dirA,
            path: `${dirA}\\web`,
            pluginCount: 0,
            dataSize: 0,
            modified: "",
            hasPatch: false,
            hasLock: false,
            hasPackage: true,
          },
          {
            name: "from-scan",
            profilesDir: dirB,
            path: `${dirB}\\from-scan`,
            pluginCount: 0,
            dataSize: 0,
            modified: "",
            hasPatch: false,
            hasLock: false,
            hasPackage: true,
          },
        ]);
      }
      if (cmd === "delete_profile_cmd") {
        return Promise.resolve(null);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("from-scan")).toBeInTheDocument();
    });
    // 删除第二项（from-scan，来源 dirB），而不是选中的 web
    const delBtns = screen.getAllByText("删除");
    await user.click(delBtns[1]);
    await waitFor(() => {
      expect(screen.getByText(/删除 profile「from-scan」/)).toBeInTheDocument();
    });
    await user.click(screen.getByText("确认删除"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("delete_profile_cmd", {
        envId: "global",
        name: "from-scan",
        profilesDirStr: dirB,
      });
    });
    expect(mockInvoke).not.toHaveBeenCalledWith("delete_profile_cmd", {
      envId: "global",
      name: "from-scan",
      profilesDirStr: "",
    });
  });
});

describe("M4 健康与维护", () => {
  it("依赖检查显示缺失项并可修复", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "check_deps_cmd") {
        return Promise.resolve([
          { name: "@deepseek-ai/dsh-mcp-client", declared: "0.0.1", installed: true, issue: "ok" },
          { name: "dshmarket", declared: "^1.0", installed: false, issue: "missing" },
        ]);
      }
      if (cmd === "fix_deps_cmd") {
        return Promise.resolve({ success: true, exitCode: 0, summary: "done" });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("依赖检查")).toBeInTheDocument();
    });
    await user.click(screen.getByText("依赖检查"));
    await waitFor(() => {
      expect(screen.getByText(/1\/2 已安装/)).toBeInTheDocument();
      expect(screen.getByText("dshmarket")).toBeInTheDocument();
      expect(screen.getByText("缺失")).toBeInTheDocument();
    });
    // 修复按钮此时可用
    await user.click(screen.getByText("修复依赖"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("fix_deps_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      });
    });
  });

  it("扫描残留后显示列表，清理需二次确认", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "scan_junk_cmd") {
        return Promise.resolve([
          { name: ".generations", path: "C:\\p\\.generations", size: 2048 },
          { name: "node_modules/.cache", path: "C:\\p\\nm\\.cache", size: 1024 },
        ]);
      }
      if (cmd === "clean_junk_cmd") {
        return Promise.resolve([".generations", "node_modules/.cache"]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("扫描残留")).toBeInTheDocument();
    });
    await user.click(screen.getByText("扫描残留"));
    await waitFor(() => {
      expect(screen.getByText(".generations")).toBeInTheDocument();
      expect(screen.getByText("node_modules/.cache")).toBeInTheDocument();
    });
    // 清理前需确认
    await user.click(screen.getByText("清理残留"));
    await waitFor(() => {
      expect(screen.getByText(/清理残留缓存/)).toBeInTheDocument();
    });
    await user.click(screen.getByText("确认清理"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("clean_junk_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
        names: [".generations", "node_modules/.cache"],
      });
    });
  });

  it("健康与维护提供会话修复入口（替代导出诊断包）", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "session_vocab_cmd") {
        return Promise.resolve([{ version: "0.2.1-rc.2", count: 62, source: "C:/x/known-event-types.js", builtin: false }]);
      }
      if (cmd === "session_scan_cmd") {
        return Promise.resolve({
          dir: "C:/Users/t/.dsh/sessions",
          usedVersion: "0.2.1-rc.2",
          usedCount: 62,
          items: [
            {
              path: "C:/Users/t/.dsh/sessions/ws1/session-abc/session.v4.jsonl.zstd",
              sessionId: "session-abc",
              workspace: "ws1",
              title: "被污染的会话",
              maxSeq: 27,
              formatVersion: 4,
              lines: 30,
              size: 4096,
              modified: "2025-01-01 10:00",
              readable: true,
              tornTail: false,
              active: false,
              faulty: true,
              unknown: [{ kind: "job/registered", count: 1, seqs: [27] }],
            },
          ],
        });
      }
      if (cmd === "session_backups_cmd") {
        return Promise.resolve([]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("会话修复")).toBeInTheDocument();
    });
    await user.click(screen.getByText("会话修复"));
    // 打开对话框 → 自动拉词汇表并扫描 → 表格列表带状态徽章
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("session_vocab_cmd", { envId: "global" });
      expect(mockInvoke).toHaveBeenCalledWith("session_scan_cmd", { envId: "global", targetVersion: "0.2.1-rc.2", customDir: undefined });
    });
    await waitFor(() => {
      expect(screen.getByText(/共 1 个会话 · 正常 0 · 需修复 1 · 不可读 0/)).toBeInTheDocument();
      expect(screen.getByText("需修复")).toBeInTheDocument();
      expect(screen.getByText("被污染的会话")).toBeInTheDocument();
      expect(screen.getByText(/job\/registered×1/)).toBeInTheDocument();
    });
    // 详情面板：KV 信息 + 未知类型 seq + 备份列表
    await user.click(screen.getByText("详情"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("session_backups_cmd", { envId: "global", path: "C:/Users/t/.dsh/sessions/ws1/session-abc/session.v4.jsonl.zstd" });
      expect(screen.getByText(/seq\[27\]/)).toBeInTheDocument();
      expect(screen.getByText(/备份列表（0）/)).toBeInTheDocument();
      expect(screen.getByText("修复此会话")).toBeInTheDocument();
    });
  });
});

describe("M5 设置与 DSH 下载", () => {
  it("设置弹窗加载并保存镜像源与下载目录", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_settings_cmd") {
        return Promise.resolve({ npmRegistry: "https://registry.npmmirror.com", dshDownloadDir: "C:\\dsh-versions", githubMirror: "https://ghfast.top" });
      }
      if (cmd === "set_settings_cmd") {
        return Promise.resolve(null);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("设置")).toBeInTheDocument();
    });
    await user.click(screen.getByText("设置"));
    // 镜像源为下拉列表：getByDisplayValue 匹配 select 时取选项文本，改用 combobox + toHaveValue
    const regSelect = screen.getByRole("combobox", { name: /npm 镜像源/ });
    await waitFor(() => {
      expect(regSelect).toHaveValue("https://registry.npmmirror.com");
    });
    // 选择「npm 官方源（直连）」选项（value 为空字符串）
    await user.selectOptions(regSelect, "");
    await user.click(screen.getByText("保存"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_settings_cmd", {
        npmRegistry: "",
        dshDownloadDir: "C:\\dsh-versions",
        githubMirror: "https://ghfast.top",
        githubMirrors: [],
        launchOnBoot: false,
        autoStartProfile: false,
        autoStartOfficialDesktop: false,
      });
    });
  });

  it("设置弹窗：文案标注 (CLI/Web)，并可开启启动后自动启动官方桌面端", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_settings_cmd") {
        return Promise.resolve({
          npmRegistry: "https://registry.npmmirror.com",
          dshDownloadDir: "C:\\dsh-versions",
          githubMirror: "https://ghfast.top",
          githubMirrors: [],
          launchOnBoot: false,
          autoStartProfile: false,
          autoStartOfficialDesktop: false,
        });
      }
      if (cmd === "set_settings_cmd") return Promise.resolve(null);
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByText("设置"));
    expect(screen.getByText("启动后自动启动选中的 DSH x Profile (CLI/Web)")).toBeInTheDocument();
    const officialSwitch = await screen.findByRole("switch", { name: "启动后自动启动官方桌面端" });
    await waitFor(() => expect(officialSwitch).not.toBeDisabled());
    expect(officialSwitch).toHaveAttribute("aria-checked", "false");
    await user.click(officialSwitch);
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_settings_cmd", {
        npmRegistry: "https://registry.npmmirror.com",
        dshDownloadDir: "C:\\dsh-versions",
        githubMirror: "https://ghfast.top",
        githubMirrors: [],
        launchOnBoot: false,
        autoStartProfile: false,
        autoStartOfficialDesktop: true,
      });
    });
    expect(officialSwitch).toHaveAttribute("aria-checked", "true");
  });

  it("已开启启动后自动启动官方桌面端：打开软件时自动拉起客户端", async () => {
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_settings_cmd") {
        return Promise.resolve({
          npmRegistry: "https://registry.npmmirror.com",
          dshDownloadDir: "C:\\dsh-versions",
          githubMirror: "https://ghfast.top",
          autoStartOfficialDesktop: true,
        });
      }
      if (cmd === "get_official_desktop_status_cmd") {
        return Promise.resolve({
          running: false,
          pid: null,
          exePath: "E:\\software\\DSHD\\DeepSeek Harness.exe",
          version: "0.2.2-rc.5",
        });
      }
      if (cmd === "start_official_desktop_cmd") return Promise.resolve(4321);
      if (cmd === "list_all_profiles") return Promise.resolve([]);
      return mockAllDefault(cmd);
    });
    render(<App />);
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_official_desktop_cmd", {
        customExe: "E:\\software\\DSHD\\DeepSeek Harness.exe",
      });
    });
  });

  it("DSH 下载：列版本 → 选版本 → 安装 → 添加环境", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_settings_cmd") {
        return Promise.resolve({ npmRegistry: "https://registry.npmmirror.com", dshDownloadDir: "C:\\dsh-versions" });
      }
      if (cmd === "list_dsh_versions_cmd") {
        return Promise.resolve([
          { version: "0.1.7-rc.2", tags: ["next"] },
          { version: "0.1.5-rc.3", tags: ["latest"] },
        ]);
      }
      if (cmd === "install_dsh_version_cmd") {
        return Promise.resolve({ success: true, exitCode: 0, summary: "ok", binPath: "C:\\dsh-versions\\dsh-0.1.5-rc.3\\node_modules\\.bin\\dsh.cmd", version: "0.1.5-rc.3" });
      }
      if (cmd === "add_manual_env") {
        return Promise.resolve({ id: "manual-x", name: "dsh 0.1.5-rc.3 (dsh 0.1.5-rc.3)", source: "manual", version: "0.1.5-rc.3", homeDir: "C:\\Users\\test\\.dsh", runCommand: "C:\\dsh-versions\\dsh-0.1.5-rc.3\\node_modules\\.bin\\dsh.cmd", binPath: null, scanProfilesDir: null });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("下载DSH")).toBeInTheDocument();
    });
    await user.click(screen.getByText("下载DSH"));
    await waitFor(() => {
      expect(screen.getByText("0.1.5-rc.3")).toBeInTheDocument();
    });
    await user.click(screen.getByText("安装 dsh 0.1.5-rc.3"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("install_dsh_version_cmd", {
        version: "0.1.5-rc.3",
        targetDir: "C:\\dsh-versions",
      });
    });
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("add_manual_env", expect.anything());
    });
  });

  it("后端返回 snake_case 字段（旧序列化泄漏）时下载弹窗不崩溃", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_settings_cmd") {
        // 模拟旧版本 Settings 未加 camelCase 时的真实返回
        return Promise.resolve({ npm_registry: "https://registry.npmmirror.com", dsh_download_dir: "C:\\dsh-versions" });
      }
      if (cmd === "list_dsh_versions_cmd") {
        return Promise.resolve([{ version: "0.1.5-rc.3", tags: ["latest"] }]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("下载DSH")).toBeInTheDocument();
    });
    // 点击后不崩溃、能正常显示版本列表与安装按钮
    fireEvent.click(screen.getByText("下载DSH"));
    await waitFor(() => {
      expect(screen.getByText("安装 dsh 0.1.5-rc.3")).toBeInTheDocument();
    });
    // 目录未从 snake_case 读到 → 显示占位符而非崩溃
    expect(screen.getByPlaceholderText("下载根目录（每版本独立子目录）")).toBeInTheDocument();
  });

  it("从 localStorage 恢复上次选择的环境与 profile", async () => {
    localStorage.setItem("dshpm-sel-env", "global");
    localStorage.setItem("dshpm-sel-profile", "web");
    localStorage.setItem("dshpm-sel-port", "3456");
    // 关闭自动端口，端口输入框才可见
    localStorage.setItem("dshpm-auto-port", "0");
    render(<App />);
    await waitFor(() => {
      expect(screen.getByDisplayValue("3456")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByText(/已安装插件/)).toBeInTheDocument();
    });
    localStorage.removeItem("dshpm-sel-env");
    localStorage.removeItem("dshpm-sel-profile");
    localStorage.removeItem("dshpm-sel-port");
    localStorage.removeItem("dshpm-auto-port");
  });

  it("流式渲染：扫描未结束时已发现的 profile 立即显示", async () => {
    eventBus.clear();
    let resolveScan: (() => void) | undefined;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "scan_profiles_live") {
        // 挂起：模拟慢扫描尚未结束
        return new Promise<void>((r) => {
          resolveScan = r;
        });
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    // 扫描未出结果时显示骨架屏（替代旧的「正在扫描 Profiles…」一行字）
    expect(document.querySelector(".skeleton-list")).toBeInTheDocument();
    // 等监听注册完成（loadProfiles 内 await import 之后）
    await waitFor(() => {
      expect(eventBus.listeners.get("profile-found")?.size ?? 0).toBeGreaterThan(0);
    });
    // 流式事件到达 → 立即渲染该 profile（不等扫描结束）
    act(() => {
      eventBus.emit("profile-found", {
        name: "web",
        profilesDir: "C:\\Users\\test\\.dsh\\profiles",
        path: "C:\\Users\\test\\.dsh\\profiles\\web",
        pluginCount: 1,
        dataSize: 0,
        modified: "",
        hasPatch: false,
        hasLock: false,
        hasPackage: true,
      });
    });
    await waitFor(() => {
      expect(screen.getAllByText("web").length).toBeGreaterThan(0);
    });
    // 扫描未结束 → 追加提示仍在；列表已可见
    expect(screen.getByText("正在扫描更多 Profiles…")).toBeInTheDocument();
    // 扫描结束 → 追加提示消失
    act(() => {
      resolveScan?.();
    });
    await waitFor(() => {
      expect(screen.queryByText("正在扫描更多 Profiles…")).not.toBeInTheDocument();
    });
  });

  it("profile 体积异步回填：列表重建不会把已回填的体积打回「—」", async () => {
    const dir = "C:\\Users\\test\\.dsh\\profiles";
    let resolveScan: (() => void) | undefined;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "scan_profiles_live") {
        // 挂起：模拟扫描命令尚未返回（体积事件可能先到）
        return new Promise<void>((r) => {
          resolveScan = r;
        });
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    await waitFor(() => {
      expect(eventBus.listeners.get("profile-found")?.size ?? 0).toBeGreaterThan(0);
    });
    act(() => {
      eventBus.emit("profile-found", {
        name: "web",
        profilesDir: dir,
        path: `${dir}\\web`,
        pluginCount: 1,
        dataSize: 0,
        modified: "",
        hasPatch: false,
        hasLock: false,
        hasPackage: true,
      });
    });
    await waitFor(() => {
      expect(screen.getByText(/1 插件 · —/)).toBeInTheDocument();
    });
    // 体积事件先到（后端在后台线程算体积，可能早于扫描命令返回）
    await waitFor(() => {
      expect(eventBus.listeners.get("profile-size")?.size ?? 0).toBeGreaterThan(0);
    });
    act(() => {
      eventBus.emit("profile-size", {
        name: "web",
        profilesDir: dir,
        dataSize: Math.round(693.1 * 1024 * 1024),
      });
    });
    await waitFor(() => {
      expect(screen.getByText(/693\.1 MB/)).toBeInTheDocument();
    });
    // 扫描返回 → 列表按 profile-found 的快照重建（dataSize:0）。
    // 回归点：旧实现会把已回填的体积覆盖成「—」，新实现按体积账回填。
    await act(async () => {
      resolveScan?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByText("正在扫描更多 Profiles…")).not.toBeInTheDocument();
    });
    expect(screen.getByText(/693\.1 MB/)).toBeInTheDocument();
    expect(screen.queryByText(/1 插件 · —/)).not.toBeInTheDocument();
  });

  it("webReady=false 继续等，webReady=true 即报「服务已就绪」并展示地址", async () => {
    // 第一次轮询：端口通但尚未就绪（webReady=false）
    let calls = 0;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "start_dsh_cmd") {
        return Promise.resolve({ success: true, pid: 1, message: "已启动", port: 3080, url: "http://127.0.0.1:3080" });
      }
      if (cmd === "dsh_status") {
        calls += 1;
        // 前 2 次：未就绪；之后：就绪（带 token 地址）
        const ready = calls > 2;
        return Promise.resolve({
          running: true,
          process: null,
          portOpen: true,
          webReady: ready,
          url: ready ? "http://127.0.0.1:3080/?token=abc" : "http://127.0.0.1:3080",
        });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      // profile 名会同时出现在中栏列表与右栏标题，用 getAllByText 避免歧义
      expect(screen.getAllByText("web").length).toBeGreaterThan(0);
    });
    await user.click(screen.getByText("启动 DSH"));
    // 未就绪阶段：不应出现「服务已就绪」
    await waitFor(() => {
      expect(screen.getByText(/正在等待服务就绪/)).toBeInTheDocument();
    });
    // token URL 出现后才报就绪，且展示带 token 的地址
    await waitFor(
      () => {
        expect(screen.getByText(/服务已就绪：http:\/\/127\.0\.0\.1:3080\/\?token=abc/)).toBeInTheDocument();
      },
      { timeout: 8000 },
    );
  });

  it("webReady 无 token 也算就绪：显示自动登录，不再说「生成中」", async () => {
    // 新语义：免 token 自动登录，HTTP 可访问即就绪
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "start_dsh_cmd") {
        return Promise.resolve({ success: true, pid: 1, message: "已启动", port: 3080, url: "http://127.0.0.1:3080" });
      }
      if (cmd === "dsh_status") {
        return Promise.resolve({
          running: true,
          process: null,
          portOpen: true,
          webReady: true,
          url: "http://127.0.0.1:3080",
        });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("web")).toBeInTheDocument();
    });
    await user.click(screen.getByText("启动 DSH"));
    await waitFor(
      () => {
        expect(screen.getByText(/服务已就绪：.*自动登录/)).toBeInTheDocument();
      },
      { timeout: 8000 },
    );
    // 不应再出现已废弃的「生成中」旧文案
    expect(screen.queryByText(/认证地址生成中/)).not.toBeInTheDocument();
    expect(screen.queryByText(/服务已就绪/)).toBeInTheDocument();
  });

  it("token 已就绪：直接展示可复制的 token 地址", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "start_dsh_cmd") {
        return Promise.resolve({ success: true, pid: 1, message: "已启动", port: 3080, url: "http://127.0.0.1:3080/?token=late" });
      }
      if (cmd === "dsh_status") {
        return Promise.resolve({
          running: true,
          process: null,
          portOpen: true,
          webReady: true,
          url: "http://127.0.0.1:3080/?token=late",
        });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("web")).toBeInTheDocument();
    });
    await user.click(screen.getByText("启动 DSH"));
    await waitFor(
      () => {
        expect(screen.getByText(/服务已就绪：http:\/\/127\.0\.0\.1:3080\/\?token=late/)).toBeInTheDocument();
      },
      { timeout: 8000 },
    );
    expect(screen.queryByText(/自动登录/)).not.toBeInTheDocument();
  });

  it("系统测试：DSH 已在运行时，全局轮询也能把「生成中」刷成「服务已就绪」", async () => {
    // 不点启动——模拟应用重启后 DSH 仍在跑、token 行后到的场景
    let statusCalls = 0;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_running_cmd") {
        return Promise.resolve([
          {
            envId: "global",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            profile: "web",
            pid: 999,
            port: 3080,
            startedAt: "",
            url: "http://127.0.0.1:3080",
            logPath: "C:\\Users\\test\\AppData\\Local\\Temp\\dshpm-run-web-1.log",
          },
        ]);
      }
      if (cmd === "dsh_status") {
        statusCalls += 1;
        const hasToken = statusCalls > 1;
        return Promise.resolve({
          running: true,
          process: null,
          portOpen: true,
          webReady: true,
          url: hasToken ? "http://127.0.0.1:3080/?token=syscheck" : "http://127.0.0.1:3080",
        });
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    // 全局 3s 轮询会调 dsh_status；token 一出现就应显示就绪（无需点启动）
    await waitFor(
      () => {
        expect(screen.getByText(/服务已就绪：http:\/\/127\.0\.0\.1:3080\/\?token=syscheck/)).toBeInTheDocument();
      },
      { timeout: 10000 },
    );
  });

  it("启动前发现残留 node 弹确认框：清理并启动会先 kill_orphans 再 start", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "find_orphan_nodes_cmd") {
        return Promise.resolve([
          { pid: 24716, port: 10722, cmdline: '"node" "C:\\dsh\\bin.js" --profile web --no-open --port 10722' },
        ]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("web")).toBeInTheDocument();
    });
    await user.click(screen.getByText("启动 DSH"));
    // 弹出残留确认框（严格匹配结果 + 手动确认）
    await waitFor(() => {
      expect(screen.getByText(/发现 1 个残留的 node 进程/)).toBeInTheDocument();
    });
    expect(screen.getByText(/PID 24716/)).toBeInTheDocument();
    // 清理并启动：先 kill_orphans（携带候选 PID），再 start_dsh_cmd
    await user.click(screen.getByText("清理并启动"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("kill_orphans_cmd", { pids: [24716] });
    });
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_dsh_cmd", expect.anything());
    });
  });

  it("残留确认框点「取消启动」不调 start_dsh_cmd", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "find_orphan_nodes_cmd") {
        return Promise.resolve([{ pid: 999, port: 0, cmdline: "node bin.js --profile web" }]);
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("web")).toBeInTheDocument();
    });
    await user.click(screen.getByText("启动 DSH"));
    await waitFor(() => {
      expect(screen.getByText(/发现 1 个残留的 node 进程/)).toBeInTheDocument();
    });
    await user.click(screen.getByText("取消启动"));
    await new Promise((r) => setTimeout(r, 100));
    const starts = mockInvoke.mock.calls.filter((c) => c[0] === "start_dsh_cmd");
    expect(starts).toHaveLength(0);
    const kills = mockInvoke.mock.calls.filter((c) => c[0] === "kill_orphans_cmd");
    expect(kills).toHaveLength(0);
  });

  it("启动后不等扫描完成：上次 profile 来源目录立即恢复并可直接启动", async () => {
    localStorage.setItem("dshpm-sel-env", "global");
    localStorage.setItem("dshpm-sel-profile", "web");
    localStorage.setItem("dshpm-sel-profile-dir", "C:\\Users\\test\\.dsh\\profiles");
    // 扫描挂起：模拟慢扫描未结束（profiles 列表仍为空）
    mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
      const a = (args ?? {}) as Record<string, unknown>;
      if (cmd === "scan_profiles_live" || cmd === "list_all_profiles") {
        return new Promise(() => {});
      }
      if (cmd === "start_dsh_cmd") {
        return Promise.resolve({
          success: true,
          pid: 12345,
          message: "已启动",
          port: a.port ?? 3080,
          url: "http://localhost:3080",
        });
      }
      if (cmd === "dsh_status") {
        return Promise.resolve({ running: true, process: null, portOpen: true, webReady: true, url: "http://127.0.0.1:3080/?token=t" });
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    // 右栏标题立即显示（不等扫描）：Profile 名称来自上次记忆
    await waitFor(() => {
      expect(document.querySelector(".panel.wide .profile-src")?.textContent).toMatch(/Profile: web/);
    });
    // 启动按钮可用，点击后以记住的来源目录启动
    const btn = await screen.findByRole("button", { name: /启动 DSH/ });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("start_dsh_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      });
    });
    localStorage.removeItem("dshpm-sel-env");
    localStorage.removeItem("dshpm-sel-profile");
    localStorage.removeItem("dshpm-sel-profile-dir");
  });

  it("设置弹窗：关于本项目与检查更新", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_settings_cmd") {
        return Promise.resolve({ npmRegistry: "https://registry.npmmirror.com", dshDownloadDir: "C:\\dsh-versions", githubMirror: "https://ghfast.top" });
      }
      if (cmd === "check_update_cmd") {
        return Promise.resolve({ current: "0.2.0", latest: "0.3.31", hasUpdate: true, url: "https://github.com/Liaoyuanxinghuo/DSH-Plugin-Manager/", error: "" });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("设置")).toBeInTheDocument();
    });
    await user.click(screen.getByText("设置"));
    // 关于本项目：点开后显示项目地址按钮
    await user.click(screen.getByText("关于本项目"));
    await waitFor(() => {
      expect(screen.getByText("项目地址（GitHub）")).toBeInTheDocument();
    });
    // 检查更新：mock 返回有新版本 → 显示提示（关于对话框中的按钮，位于设置面板按钮之后）
    await user.click(screen.getAllByText("检查更新")[1]);
    await waitFor(() => {
      expect(screen.getByText(/发现新版本/)).toBeInTheDocument();
    });
    expect(mockInvoke).toHaveBeenCalledWith("check_update_cmd");
    // 下载更新：mock 返回保存路径 → 显示完成
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_settings_cmd") {
        return Promise.resolve({ npmRegistry: "https://registry.npmmirror.com", dshDownloadDir: "C:\\dsh-versions", githubMirror: "https://ghfast.top" });
      }
      if (cmd === "check_update_cmd") {
        return Promise.resolve({ current: "0.2.0", latest: "0.3.31", hasUpdate: true, url: "https://github.com/Liaoyuanxinghuo/DSH-Plugin-Manager/", error: "" });
      }
      if (cmd === "download_update_cmd") {
        return Promise.resolve("C:\\Users\\test\\Downloads\\DSH Manager_0.3.31_x64-setup.exe");
      }
      return mockAllDefault(cmd);
    });
    await user.click(screen.getByText("下载 v0.3.31"));
    await waitFor(() => {
      expect(screen.getByText(/已保存/)).toBeInTheDocument();
    });
    expect(mockInvoke).toHaveBeenCalledWith("download_update_cmd", { version: "0.3.31" });
    // 打开所在文件夹
    await user.click(screen.getByText("打开所在文件夹"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("open_path", { path: "C:\\Users\\test\\Downloads\\DSH Manager_0.3.31_x64-setup.exe" });
    });
    // 关闭程序并更新：启动安装程序
    await user.click(screen.getByText("关闭程序并更新"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("launch_installer_and_exit_cmd", { path: "C:\\Users\\test\\Downloads\\DSH Manager_0.3.31_x64-setup.exe" });
    });
  });
});

describe("拖拽排序与箭头", () => {
  // jsdom 的 getBoundingClientRect 恒为 0，拖拽悬停计算依赖它 → 按 DOM 顺序模拟每项高度 50
  const mockRects = () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const items = document.body.querySelectorAll(".drag-item");
      const idx = Array.prototype.indexOf.call(items, this);
      const top = idx >= 0 ? idx * 50 : 0;
      return {
        top,
        height: 50,
        bottom: top + 50,
        left: 0,
        right: 100,
        width: 100,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });
  };

  it("设置弹窗支持切换主题（暗夜/浅白/浅蓝）并持久化到 localStorage 与 html", async () => {
    localStorage.removeItem("dshpm-theme");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_settings_cmd") {
        return Promise.resolve({ npmRegistry: "", dshDownloadDir: "C:\\dsh-versions", githubMirror: "" });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("设置")).toBeInTheDocument();
    });
    await user.click(screen.getByText("设置"));

    // 默认应为 dark
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    // 切换到浅白
    const lightBtn = screen.getByText("浅白");
    await user.click(lightBtn);
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem("dshpm-theme")).toBe("light");

    // 切换到浅蓝（DeepSeek 蓝）
    const deepseekBtn = screen.getByText("浅蓝");
    await user.click(deepseekBtn);
    expect(document.documentElement.getAttribute("data-theme")).toBe("deepseek");
    expect(localStorage.getItem("dshpm-theme")).toBe("deepseek");

    // 切换回暗夜
    const darkBtn = screen.getByText("暗夜");
    await user.click(darkBtn);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(localStorage.getItem("dshpm-theme")).toBe("dark");
  });
  it("拖动 profile 排序并持久化到 localStorage", async () => {
    mockRects();
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          { name: "web", profilesDir: "C:\\Users\\test\\.dsh\\profiles", path: "C:\\p\\web", pluginCount: 1, dataSize: 0, modified: "", hasPatch: false, hasLock: false, hasPackage: true },
          { name: "pmgh", profilesDir: "C:\\Users\\test\\.dsh\\profiles", path: "C:\\p\\pmgh", pluginCount: 2, dataSize: 0, modified: "", hasPatch: false, hasLock: false, hasPackage: true },
        ]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("pmgh")).toBeInTheDocument();
    });
    const items = document.body.querySelectorAll(".profile-item");
    expect(items.length).toBe(2);
    // pointer 拖拽：按下 pmgh（第 2 项）→ 移动到第 1 项上方 → 松手
    fireEvent.pointerDown(items[1], { button: 0, clientX: 10, clientY: 120 });
    fireEvent.pointerMove(items[1], { clientX: 10, clientY: 60, pointerId: 1 });
    fireEvent.pointerUp(items[1], { clientX: 10, clientY: 60, pointerId: 1 });
    const names = [...document.body.querySelectorAll(".profile-name")].map((x) => x.textContent ?? "");
    expect(names[0]).toContain("pmgh");
    expect(names[1]).toContain("web");
    const stored = localStorage.getItem("dshpm-prof-order");
    expect(stored).toBeTruthy();
    expect(stored!.indexOf("pmgh")).toBeLessThan(stored!.indexOf("web"));
  });

  it("拖动 DSH 环境排序并持久化到 localStorage", async () => {
    mockRects();
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "scan_envs") {
        return Promise.resolve([
          { id: "global", name: "Global CLI", source: "globalCli", version: "0.1.0-rc.7", homeDir: "C:\\Users\\test\\.dsh", runCommand: "dsh", binPath: null, scanProfilesDir: null },
          { id: "manual-x", name: "Manual dsh", source: "manual", version: "0.1.5-rc.3", homeDir: "C:\\Users\\test\\.dsh", runCommand: "C:\\d\\dsh.cmd", binPath: null, scanProfilesDir: null },
        ]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("Manual dsh")).toBeInTheDocument();
    });
    const items = document.body.querySelectorAll(".env-item");
    expect(items.length).toBe(2);
    // 拖动第 1 项（global）下移到第 2 项之后
    fireEvent.pointerDown(items[0], { button: 0, clientX: 10, clientY: 0 });
    fireEvent.pointerMove(items[0], { clientX: 10, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(items[0], { clientX: 10, clientY: 140, pointerId: 1 });
    const stored = localStorage.getItem("dshpm-env-order");
    expect(stored).toBeTruthy();
    const order = JSON.parse(stored!);
    expect(order[0]).toBe("manual-x");
    expect(order[1]).toBe("global");
  });

  it("导入导出按钮箭头方向正确", async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("导入")).toBeInTheDocument();
    });
    await waitFor(() => {
      // 默认 mock 有两个 profile，各有一个导出按钮
      expect(screen.getAllByText("导出").length).toBeGreaterThan(0);
    });
  });
});


describe("整合包导入导出与备注", () => {
  it("导入按钮打开导入对话框：提供完整 zip 与整合包两个选项", async () => {
    render(<App />);
    // 等环境加载完成（selectedEnv 就绪，否则导入按钮 disabled 点击无效）
    await waitFor(() => {
      expect(screen.getByText(/全局 CLI/)).toBeInTheDocument();
    });
    const user = userEvent.setup();
    await user.click(screen.getByText("导入"));
    // 选项卡片文本带 emoji 前缀，用正则匹配
    expect(screen.getByText(/完整 profile zip/)).toBeInTheDocument();
    expect(screen.getByText(/整合包（.dspack）/)).toBeInTheDocument();
  });

  it("导出弹窗提供整合包类型：填包名后出现导出整合包按钮", async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByText("导出").length).toBeGreaterThan(0);
    });
    const user = userEvent.setup();
    await user.click(screen.getAllByText("导出")[0]);
    // 三张去向卡片：完整备份 / 整合包 / 克隆副本
    expect(screen.getByText("完整备份 zip")).toBeInTheDocument();
    expect(screen.getByText("克隆副本")).toBeInTheDocument();
    await user.click(screen.getByText("整合包 .dspack"));
    expect(screen.getByText("选择位置并导出")).toBeInTheDocument();
    // 包名默认取 profile 名
    const nameInput = screen.getByPlaceholderText("如 my-pack") as HTMLInputElement;
    expect(nameInput.value).toBeTruthy();
  });

  it("右键 profile 出行菜单，点「备注」打开弹窗，保存调用 save_profile_note_cmd", async () => {
    mockInvoke.mockClear();
    render(<App />);
    // 等列表渲染：用 .profile-item 存在性判断（右栏详情也会显示 profile 名，getByText 会多匹配）
    await waitFor(() => {
      expect(document.querySelector(".profile-item")).toBeTruthy();
    });
    const item = document.querySelector(".profile-item") as HTMLElement;
    fireEvent.contextMenu(item);
    // 右键先出行菜单（重命名 / 备注），再点「备注」进弹窗
    const user = userEvent.setup();
    await user.click(screen.getByText("📝 备注 / 适配版本"));
    expect(screen.getByText(/备注「web」/)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/此 profile 用于/), "测试备注");
    await user.selectOptions(screen.getByRole("combobox"), "0.1.0-rc.7");
    await user.click(screen.getByText("保存备注"));
    await waitFor(() => {
      expect(
        mockInvoke.mock.calls.some((c) => {
          const args = c[1] as Record<string, unknown>;
          return c[0] === "save_profile_note_cmd" && String(args.note).includes("测试备注") && args.hintVersion === "0.1.0-rc.7";
        }),
      ).toBe(true);
    });
  });
});

describe("便携 Git 检测与初始化提示", () => {
  /** 在 beforeEach 的 mockAll 之上只覆盖 git 状态，其余命令照旧 */
  function withGitStatus(status: string) {
    const prev = mockInvoke.getMockImplementation()!;
    mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "check_portable_git_cmd") return Promise.resolve(status);
      return (prev as (c: string, a?: unknown) => Promise<unknown>)(cmd, args);
    });
  }

  it("系统已装 Git：不提示、不下载便携 Git（无缺 Git 横幅）", async () => {
    withGitStatus("system");
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/全局 CLI/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/未检测到可用的运行环境/)).not.toBeInTheDocument();
    expect(screen.queryByText("⚡ 初始化环境")).not.toBeInTheDocument();
    expect(screen.getByText("下载DSH")).toBeInTheDocument();
  });

  it("系统无 Git：启动时提示初始化便携 Git", async () => {
    withGitStatus("none");
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/未检测到可用的运行环境/)).toBeInTheDocument();
    });
    // 横幅点明缺 Git 与初始化入口（横幅 + 左栏各有一个「初始化环境」按钮）
    expect(screen.getByText(/github:\/git\+ 依赖需要/)).toBeInTheDocument();
    expect(screen.getAllByText("⚡ 初始化环境").length).toBeGreaterThan(0);
    expect(screen.queryByText("下载DSH")).not.toBeInTheDocument();
  });

  it("便携 Git 已就绪：不提示缺 Git", async () => {
    withGitStatus("portable");
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/全局 CLI/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/未检测到可用的运行环境/)).not.toBeInTheDocument();
    expect(screen.getByText("下载DSH")).toBeInTheDocument();
  });

  it("点「初始化环境」调用 init_portable_runtime_cmd（Node+Git 一并初始化）", async () => {
    withGitStatus("none");
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByText("⚡ 初始化环境").length).toBeGreaterThan(0);
    });
    mockInvoke.mockClear();
    const user = userEvent.setup();
    await user.click(screen.getAllByText("⚡ 初始化环境")[0]);
    await waitFor(() => {
      expect(mockInvoke.mock.calls.some((c) => c[0] === "init_portable_runtime_cmd")).toBe(true);
    });
    await waitFor(() => {
      expect(screen.getByText(/运行环境就绪/)).toBeInTheDocument();
    });
  });
});

describe("官方桌面版 (desktop) 适配", () => {
  it("进入官方桌面端工作区：隐藏中栏 Profile 列表，左栏展示客户端控制", async () => {
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          {
            name: "desktop",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\desktop",
            pluginCount: 2,
            dataSize: 1024,
            modified: "2026-10-10",
            hasPatch: true,
            hasLock: true,
            hasPackage: true,
          },
        ]);
      }
      if (cmd === "get_official_desktop_status_cmd") {
        return Promise.resolve({
          running: false,
          pid: null,
          exePath: "E:\\software\\DSHD\\DeepSeek Harness.exe",
        });
      }
      return mockAllDefault(cmd);
    });

    render(<App />);
    // 中栏 Profile 列表隐藏
    expect(document.querySelectorAll(".profile-item")).toHaveLength(0);
    // 左栏桌面端控制：状态 + 启动按钮
    await waitFor(() => {
      expect(screen.getByText("启动官方桌面")).toBeInTheDocument();
    });
    expect(screen.getByText("客户端状态")).toBeInTheDocument();
    expect(screen.queryByText("删除")).not.toBeInTheDocument();
  });

  it("官方桌面版运行中时展示运行状态与「⏹ 停止官方桌面」按钮", async () => {
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          {
            name: "desktop",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\desktop",
            pluginCount: 2,
            dataSize: 1024,
            modified: "2026-10-10",
            hasPatch: true,
            hasLock: true,
            hasPackage: true,
          },
        ]);
      }
      if (cmd === "get_official_desktop_status_cmd") {
        return Promise.resolve({
          running: true,
          pid: 50504,
          exePath: "E:\\software\\DSHD\\DeepSeek Harness.exe",
        });
      }
      return mockAllDefault(cmd);
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/● 运行中（官方桌面）/)).toBeInTheDocument();
    });
    expect(screen.getByText("⏹ 停止官方桌面")).toBeInTheDocument();
    expect(document.querySelectorAll(".profile-item")).toHaveLength(0);
  });

  it("桌面端工作区未扫描到官方客户端时，提示并可点击官网链接下载", async () => {
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") return Promise.resolve([]);
      if (cmd === "get_official_desktop_status_cmd") {
        return Promise.resolve({ running: false, pid: null, exePath: null });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    render(<App />);
    const link = await screen.findByText("https://www.deepseek.com/harness/");
    expect(screen.getByText("⬇ 未检测到官方桌面客户端")).toBeInTheDocument();
    expect(screen.queryByText("启动官方桌面")).not.toBeInTheDocument();
    expect(screen.getAllByText("去官网下载").length).toBeGreaterThan(0);
    await user.click(link);
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("open_url_cmd", {
        url: "https://www.deepseek.com/harness/",
      });
    });
  });

  it("未检测到官方客户端时：可手动指定额外扫描目录并清除，自动检测仍保留", async () => {
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    let manualDir: string | null = null;
    const status = () =>
      manualDir
        ? {
            running: false,
            pid: null,
            exePath: "D:\\Apps\\DeepSeek Harness\\DeepSeek Harness.exe",
            version: "0.3.0-rc.2",
            manualDir,
          }
        : { running: false, pid: null, exePath: null, manualDir: null };
    mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "list_all_profiles") return Promise.resolve([]);
      if (cmd === "get_official_desktop_status_cmd") return Promise.resolve(status());
      if (cmd === "set_official_desktop_dir_cmd") {
        const dir = (args as { dir?: string | null } | undefined)?.dir;
        manualDir = dir ?? null;
        return Promise.resolve(status());
      }
      return mockAllDefault(cmd);
    });
    vi.mocked(mockOpen).mockResolvedValueOnce("D:\\Apps\\DeepSeek Harness");
    const user = userEvent.setup();
    render(<App />);

    // 空状态说明强调“只是额外扫描目录，不是只扫描这里”
    expect(await screen.findByText(/手动指定只是额外增加一个扫描目录/)).toBeInTheDocument();
    const pickBtn = screen.getAllByRole("button", { name: /手动指定安装位置/ })[0];
    await user.click(pickBtn);

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_official_desktop_dir_cmd", {
        dir: "D:\\Apps\\DeepSeek Harness",
      });
    });
    // 手动目录生效后扫描到客户端，左侧显示程序位置与额外扫描目录
    expect(await screen.findByText("启动官方桌面")).toBeInTheDocument();
    expect(screen.getAllByText("D:\\Apps\\DeepSeek Harness").length).toBeGreaterThan(0);

    // 清除手动目录：传 null，自动检测照常工作
    await user.click(screen.getByRole("button", { name: "清除" }));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_official_desktop_dir_cmd", { dir: null });
    });
    expect(await screen.findByText("⬇ 未检测到官方桌面客户端")).toBeInTheDocument();
  });

  it("未记录工作区时默认进入官方桌面端，并记住上次选择", async () => {
    localStorage.removeItem("dshpm-workspace-mode");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          {
            name: "web",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\web",
            pluginCount: 2,
            dataSize: 1024,
            modified: "2026-10-10",
            hasPatch: true,
            hasLock: true,
            hasPackage: true,
          },
        ]);
      }
      if (cmd === "get_official_desktop_status_cmd") {
        return Promise.resolve({
          running: false,
          pid: null,
          exePath: "E:\\software\\DSHD\\DeepSeek Harness.exe",
        });
      }
      return mockAllDefault(cmd);
    });
    const user = userEvent.setup();
    const first = render(<App />);
    expect(screen.getByRole("tab", { name: "官方桌面端" })).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByText("启动官方桌面")).toBeInTheDocument();
    // 桌面模式没有中栏 Profile 列表
    expect(document.querySelectorAll(".profile-item")).toHaveLength(0);
    await waitFor(() => {
      expect(localStorage.getItem("dshpm-workspace-mode")).toBe("desktop");
    });
    // 切到 CLI，记住选择
    await user.click(screen.getByRole("tab", { name: "CLI / Web" }));
    await waitFor(() => {
      expect(localStorage.getItem("dshpm-workspace-mode")).toBe("cli");
    });
    expect((await screen.findAllByText("web")).length).toBeGreaterThan(0);
    first.unmount();
    // 重新打开：沿用上次的 CLI 选择
    render(<App />);
    expect(screen.getByRole("tab", { name: "CLI / Web" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => {
      expect(document.querySelectorAll(".profile-item").length).toBeGreaterThan(0);
    });
  });

describe("插件列表紧凑刷新", () => {
  it("点击插件列表标题旁的刷新按钮，重新调用 list_plugins 刷新当前 profile 插件", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTitle("刷新插件列表与状态")).toBeInTheDocument();
    });
    mockInvoke.mockClear();
    await user.click(screen.getByTitle("刷新插件列表与状态"));
    await waitFor(() => {
      expect(mockInvoke.mock.calls.some((c) => c[0] === "list_plugins")).toBe(true);
    });
    expect(screen.getByText(/已刷新插件状态/)).toBeInTheDocument();
  });
});
});

describe("官方桌面端版本回退", () => {
  it("左栏显示当前版本，点击「版本回退」列出旧版本并可确认回退", async () => {
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    const user = userEvent.setup();
    let currentVersion = "0.3.0-rc.2";
    let rollbackArg: string | null = null;
    mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "get_official_desktop_status_cmd") {
        return Promise.resolve({
          running: false,
          pid: null,
          exePath: "E:\\software\\DSHD\\DeepSeek Harness.exe",
          version: currentVersion,
        });
      }
      if (cmd === "list_official_desktop_rollback_versions_cmd") {
        return Promise.resolve([
          { version: "0.3.0-rc.1", url: "https://download.deepseek.com/a.exe", size: 311474648, cached: false },
          { version: "0.2.2-rc.5", url: "https://download.deepseek.com/b.exe", size: 299594368, cached: true },
        ]);
      }
      if (cmd === "rollback_official_desktop_cmd") {
        rollbackArg = (args as { targetVersion?: string } | undefined)?.targetVersion ?? null;
        currentVersion = rollbackArg ?? currentVersion;
        return Promise.resolve(currentVersion);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("v0.3.0-rc.2")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "版本回退" }));
    expect(await screen.findByText("回退官方桌面端版本")).toBeInTheDocument();
    expect(screen.getByText(/不会修改 desktop Profile/)).toBeInTheDocument();
    expect(await screen.findByText("v0.3.0-rc.1")).toBeInTheDocument();
    expect(screen.getByText("本地已缓存")).toBeInTheDocument();
    expect(screen.getByText(/需下载/)).toBeInTheDocument();
    // 默认选中第一个（最新的旧版本），确认回退
    await user.click(screen.getByRole("button", { name: "确认回退到 v0.3.0-rc.1" }));
    await waitFor(() => {
      expect(rollbackArg).toBe("0.3.0-rc.1");
    });
    // 成功后关闭弹窗并刷新出回退后的版本
    await waitFor(() => {
      expect(screen.queryByText("回退官方桌面端版本")).not.toBeInTheDocument();
    });
    expect(await screen.findByText("v0.3.0-rc.1")).toBeInTheDocument();
  });

  it("没有可回退旧版本时，弹窗提示且确认按钮禁用", async () => {
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    const user = userEvent.setup();
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_official_desktop_status_cmd") {
        return Promise.resolve({
          running: false,
          pid: null,
          exePath: "E:\\software\\DSHD\\DeepSeek Harness.exe",
          version: "0.1.7-rc.1.20260924.1",
        });
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("v0.1.7-rc.1.20260924.1")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "版本回退" }));
    expect(await screen.findByText("没有可回退的旧版本")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认回退" })).toBeDisabled();
  });
});

function mockAllDefault(cmd: string) {
  switch (cmd) {
    case "check_portable_runtime_cmd":
      return Promise.resolve(true);
    case "check_portable_git_cmd":
      return Promise.resolve("system");
    case "init_portable_runtime_cmd":
      return Promise.resolve("便携运行时已就绪");
    case "list_scan_dirs":
      return Promise.resolve([]);
    case "list_profiles_from_dir":
      return Promise.resolve([]);
    case "scan_envs":
      return Promise.resolve([
        {
          id: "global",
          name: "全局 CLI (dsh 0.1.0-rc.7)",
          source: "globalCli",
          version: "0.1.0-rc.7",
          homeDir: "C:\\Users\\test\\.dsh",
          runCommand: "dsh",
          binPath: null,
          scanProfilesDir: null,
        },
      ]);
    case "list_all_profiles":
      return Promise.resolve([
        {
          name: "web",
          profilesDir: "C:\\Users\\test\\.dsh\\profiles",
          path: "C:\\Users\\test\\.dsh\\profiles\\web",
          pluginCount: 1,
          dataSize: 0,
          modified: "",
          hasPatch: false,
          hasLock: false,
          hasPackage: true,
        },
      ]);
    case "list_plugins":
      return Promise.resolve([
        {
          name: "@deepseek-ai/dsh-mcp-client",
          spec: "0.0.1-rc.1",
          isBundle: false,
          compatible: null,
          incompatibleReason: null,
          isDisabled: false,
        },
        {
          name: "@michengai/dsh-codex-ui",
          spec: "^1.1.18",
          isBundle: true,
          compatible: null,
          incompatibleReason: null,
          isDisabled: true,
        },
      ]);
    case "list_official_plugins":
      return Promise.resolve(mockOfficialPlugins);
    case "set_official_plugin_enabled_cmd":
      return Promise.resolve(null);
    case "list_running_cmd":
      return Promise.resolve([]);
    case "find_orphan_nodes_cmd":
      return Promise.resolve([]);
    case "kill_orphans_cmd":
      return Promise.resolve([]);
    case "dsh_status":
      return Promise.resolve({ running: true, process: null, portOpen: true, webReady: true, url: "http://127.0.0.1:3080/?token=t" });
    case "list_browsers_cmd":
      return Promise.resolve(mockBrowsers);
    case "get_env_paths":
      return Promise.resolve({
        homeDir: "C:\\Users\\test\\.dsh",
        profileDir: "C:\\Users\\test\\.dsh\\profiles\\web",
        profilesDir: "C:\\Users\\test\\.dsh\\profiles",
        sessionsDir: "C:\\Users\\test\\.dsh\\sessions",
        logsDir: "C:\\Users\\test\\.dsh\\logs",
        binPath: null,
      });
    case "get_official_desktop_status_cmd":
      return Promise.resolve({ running: false, pid: null, exePath: "C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe" });
    case "start_official_desktop_cmd":
      return Promise.resolve(12345);
    case "stop_official_desktop_cmd":
      return Promise.resolve(null);
    case "list_official_desktop_rollback_versions_cmd":
      return Promise.resolve([]);
    case "rollback_official_desktop_cmd":
      return Promise.resolve("0.2.2-rc.5");
    default:
      return Promise.resolve(null);
  }
}

describe("首次使用引导（空状态）", () => {
  /** 在 beforeEach 的 mockAll 之上覆盖部分命令，其余照旧 */
  function withOverrides(overrides: Record<string, () => Promise<unknown>>) {
    const prev = mockInvoke.getMockImplementation()!;
    mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
      if (overrides[cmd]) return overrides[cmd]();
      return (prev as (c: string, a?: unknown) => Promise<unknown>)(cmd, args);
    });
  }

  it("首跑：左栏两步指引 + 中栏第3步预告 + 右栏最后一步", async () => {
    withOverrides({
      check_portable_runtime_cmd: () => Promise.resolve(false),
      check_portable_git_cmd: () => Promise.resolve("none"),
      scan_envs: () => Promise.resolve([]),
      list_all_profiles: () => Promise.resolve([]),
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("首次使用，分两步：")).toBeInTheDocument();
    });
    expect(screen.getByText("准备运行环境")).toBeInTheDocument();
    expect(screen.getByText("⚡ 一键初始化环境")).toBeInTheDocument();
    expect(screen.getByText("获取 DSH 环境")).toBeInTheDocument();
    expect(screen.getByText("⬇ 下载 DSH")).toBeInTheDocument();
    expect(screen.getByText("第 3 步 · 准备 Profile")).toBeInTheDocument();
    expect(screen.getByText(/先从左栏的第 1 步开始/)).toBeInTheDocument();
    expect(screen.getByText(/最后一步：选组合，启动/)).toBeInTheDocument();
    expect(screen.getByText("① 运行环境")).toBeInTheDocument();
  });

  it("运行环境与 DSH 就绪、无 Profile：中栏第3步点亮，右栏进度同步", async () => {
    withOverrides({
      check_portable_runtime_cmd: () => Promise.resolve(true),
      check_portable_git_cmd: () => Promise.resolve("system"),
      list_all_profiles: () => Promise.resolve([]),
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("这个环境还没有 Profile")).toBeInTheDocument();
    });
    expect(screen.getByText("第 3 步 · 当前")).toBeInTheDocument();
    expect(screen.getByText("✨ 一键初始化（推荐）")).toBeInTheDocument();
    expect(screen.getByText(/在中栏准备一个 Profile/)).toBeInTheDocument();
    expect(screen.getByText("② DSH ✓")).toBeInTheDocument();
    expect(screen.getByText("③ Profile")).toBeInTheDocument();
  });

  it("运行环境就绪但无 DSH：第1步打勾无按钮，第2步点亮，右栏进度①✓②当前", async () => {
    withOverrides({
      check_portable_runtime_cmd: () => Promise.resolve(true),
      check_portable_git_cmd: () => Promise.resolve("system"),
      scan_envs: () => Promise.resolve([]),
      list_all_profiles: () => Promise.resolve([]),
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("首次使用，分两步：")).toBeInTheDocument();
    });
    expect(screen.getByText("Node.js + pnpm 已就绪")).toBeInTheDocument();
    expect(screen.queryByText("⚡ 一键初始化环境")).not.toBeInTheDocument();
    expect(screen.getByText(/扫描电脑上已安装的 DSH/)).toBeInTheDocument();
    expect(screen.getByText(/最后一步：选组合，启动/)).toBeInTheDocument();
    expect(screen.getByText("① 运行环境 ✓")).toBeInTheDocument();
    expect(screen.getByText("② DSH")).toBeInTheDocument();
    expect(screen.getByText("③ Profile")).toBeInTheDocument();
  });

  it("官方桌面端工作区：无运行环境也能用哨兵环境管理插件", async () => {
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    withOverrides({
      check_portable_runtime_cmd: () => Promise.resolve(false),
      check_portable_git_cmd: () => Promise.resolve("none"),
      scan_envs: () => Promise.resolve([]),
      list_all_profiles: () =>
        Promise.resolve([
          {
            name: "desktop",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\desktop",
            pluginCount: 2,
            dataSize: 0,
            modified: "2026-10-01 08:00",
            hasPatch: true,
            hasLock: false,
            hasPackage: true,
          },
        ]),
    });
    const user = userEvent.setup();
    render(<App />);
    // 中栏 Profile 列表隐藏，直接进入桌面端详情
    expect(document.querySelectorAll(".profile-item")).toHaveLength(0);
    expect(screen.queryByText(/官方桌面客户端的 Profile/)).not.toBeInTheDocument();
    expect(await screen.findByText("启动官方桌面")).toBeInTheDocument();
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("list_plugins", {
        envId: "__desktop__",
        profile: "desktop",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      });
    });
    // 切到官方插件：同样用哨兵环境拉列表
    await user.click(screen.getByRole("tab", { name: /官方插件/ }));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("list_official_plugins", {
        envId: "__desktop__",
        profile: "desktop",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      });
    });
    expect(await screen.findByText("timer")).toBeInTheDocument();
  });

  it("桌面端打开安装插件：目标为官方桌面端版本，不沿用记住的 CLI 环境", async () => {
    const profilesDir = "C:\\Users\\test\\.dsh\\profiles";
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    // 模拟之前在 CLI / Web 工作区选过普通环境与 web profile
    localStorage.setItem("dshpm-sel-env", "global");
    localStorage.setItem("dshpm-sel-profile", "web");
    localStorage.setItem("dshpm-sel-profile-dir", profilesDir);
    withOverrides({
      get_official_desktop_status_cmd: () =>
        Promise.resolve({
          running: true,
          pid: 24816,
          exePath: "C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe",
          version: "0.2.2-rc.5",
        }),
      list_all_profiles: () =>
        Promise.resolve([
          { name: "desktop", profilesDir, path: `${profilesDir}\\desktop`, pluginCount: 2, dataSize: 1024, modified: "2026-10-10", hasPatch: true, hasLock: true, hasPackage: true },
          { name: "web", profilesDir, path: `${profilesDir}\\web`, pluginCount: 1, dataSize: 1024, modified: "2026-10-10", hasPatch: true, hasLock: false, hasPackage: true },
        ]),
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("v0.2.2-rc.5")).toBeInTheDocument();
    });
    await user.click(screen.getByText("安装插件"));
    expect(await screen.findByText("安装插件到 desktop")).toBeInTheDocument();
    expect(screen.getByText("目标 官方桌面端（v0.2.2-rc.5）")).toBeInTheDocument();
    expect(screen.getByText("× desktop")).toBeInTheDocument();
    expect(screen.queryByText(/dsh 0\.1\.0-rc\.7/)).not.toBeInTheDocument();
    expect(screen.queryByText("× web")).not.toBeInTheDocument();

    // 真正提交安装时也必须走桌面端哨兵环境，而不是记住的 CLI 环境
    await user.click(screen.getByRole("tab", { name: "自定义源" }));
    await user.type(screen.getByPlaceholderText(/如：dshmarket/), "dsh-demo-plugin");
    await user.click(screen.getByRole("button", { name: "安装到 官方桌面端 × desktop" }));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("install_plugin_cmd", {
        envId: "__desktop__",
        profile: "desktop",
        profilesDirStr: profilesDir,
        spec: "dsh-demo-plugin",
      });
    });
  });

  it("环境与 Profile 均就绪：不再显示首跑指引", async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/全局 CLI/)).toBeInTheDocument();
    });
    expect(screen.queryByText("首次使用，分两步：")).not.toBeInTheDocument();
    expect(screen.queryByText("这个环境还没有 Profile")).not.toBeInTheDocument();
  });
});


describe("同名多来源 Profile 与体积回填竞态", () => {
  function mockTwoSameNameProfiles() {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          { name: "web", profilesDir: "C:\\src-a", path: "C:\\src-a\\web", pluginCount: 0, dataSize: 0, modified: "", hasPatch: false, hasLock: false, hasPackage: true },
          { name: "web", profilesDir: "C:\\src-b", path: "C:\\src-b\\web", pluginCount: 0, dataSize: 0, modified: "", hasPatch: false, hasLock: false, hasPackage: true },
        ]);
      }
      if (cmd === "start_dsh_cmd") {
        return Promise.resolve({ success: true, pid: 1, message: "ok", port: 3080, url: "http://localhost:3080" });
      }
      if (cmd === "dsh_status") {
        return Promise.resolve({ running: true, process: null, portOpen: true, webReady: true, url: "http://127.0.0.1:3080/?token=t" });
      }
      return mockAllDefault(cmd);
    });
  }

  it("行内启动把该行自己的来源目录传给 start_dsh_cmd（同名不同来源不串目录）", async () => {
    mockTwoSameNameProfiles();
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByText("启动").length).toBeGreaterThanOrEqual(2);
    });
    await user.click(screen.getAllByText("启动")[1]);
    await waitFor(() => {
      const call = mockInvoke.mock.calls.find(([c]) => c === "start_dsh_cmd");
      expect(call).toBeTruthy();
      expect((call![1] as Record<string, unknown>).profilesDirStr).toBe("C:\\src-b");
    });
  });

  it("profile 体积回填事件不会重复拉取插件列表", async () => {
    mockTwoSameNameProfiles();
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getAllByText("web")[0]);
    await waitFor(() => {
      expect(mockInvoke.mock.calls.filter(([c]) => c === "list_plugins").length).toBeGreaterThan(0);
    });
    const before = mockInvoke.mock.calls.filter(([c]) => c === "list_plugins").length;
    act(() => {
      eventBus.emit("profile-size", { name: "web", profilesDir: "C:\\src-a", dataSize: 123 });
      eventBus.emit("profile-size", { name: "web", profilesDir: "C:\\src-b", dataSize: 456 });
    });
    await new Promise((r) => setTimeout(r, 80));
    const after = mockInvoke.mock.calls.filter(([c]) => c === "list_plugins").length;
    expect(after).toBe(before);
  });
});


describe("官方自带插件（↔ 切换）", () => {
  it("点击 ↔ 切到官方视图，加载官方组合包里的插件行", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("@michengai/dsh-codex-ui")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("tab", { name: /官方插件/ }));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("list_official_plugins", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      });
    });
    await waitFor(() => {
      expect(screen.getByText("官方插件")).toBeInTheDocument();
    });
    expect(screen.getByText("DSH 自带组合包（共 1 个 / 2 行）")).toBeInTheDocument();
    expect(screen.getByText("timer")).toBeInTheDocument();
    expect(screen.getByText("@deepseek-ai/cordis-plugin-timer")).toBeInTheDocument();
    // 第三方插件不再展示
    expect(screen.queryByText("@michengai/dsh-codex-ui")).not.toBeInTheDocument();
    // 官方视图不提供安装/更新/卸载
    expect(screen.queryByText("安装插件")).not.toBeInTheDocument();
    expect(screen.queryByText("卸载")).not.toBeInTheDocument();
  });

  it("官方桌面端默认停在已安装插件页：官方插件数量无需切换即正确显示", async () => {
    localStorage.setItem("dshpm-workspace-mode", "desktop");
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_all_profiles") {
        return Promise.resolve([
          {
            name: "desktop",
            profilesDir: "C:\\Users\\test\\.dsh\\profiles",
            path: "C:\\Users\\test\\.dsh\\profiles\\desktop",
            pluginCount: 2,
            dataSize: 1024,
            modified: "2026-10-10",
            hasPatch: true,
            hasLock: true,
            hasPackage: true,
          },
        ]);
      }
      if (cmd === "get_official_desktop_status_cmd") {
        return Promise.resolve({
          running: false,
          pid: null,
          exePath: "E:\\software\\DSHD\\DeepSeek Harness.exe",
          version: "0.2.2-rc.5",
        });
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    const officialTab = await screen.findByRole("tab", { name: /官方插件/ });
    // 默认仍是「已安装插件」，但官方插件 Tab 的数量应已加载（mock 中 1 个组合包）
    expect(screen.getByRole("tab", { name: /已安装插件/ })).toHaveAttribute("aria-selected", "true");
    expect(officialTab).toHaveAttribute("aria-selected", "false");
    await waitFor(() => {
      expect(officialTab).toHaveTextContent("1");
    });
  });

  it("默认显示已安装插件，切换后记住选择（重新打开仍保持）", async () => {
    const user = userEvent.setup();
    const first = render(<App />);
    await waitFor(() => {
      expect(screen.getByText("@michengai/dsh-codex-ui")).toBeInTheDocument();
    });
    const thirdTab = screen.getByRole("tab", { name: /已安装插件/ });
    const officialTab = screen.getByRole("tab", { name: /官方插件/ });
    expect(thirdTab).toHaveAttribute("aria-selected", "true");
    expect(officialTab).toHaveAttribute("aria-selected", "false");
    expect(localStorage.getItem("dshpm-plugin-scope-v2")).toBe("third");
    // 切到官方插件 → 记住
    await user.click(officialTab);
    await waitFor(() => {
      expect(localStorage.getItem("dshpm-plugin-scope-v2")).toBe("official");
    });
    first.unmount();
    // 重新挂载应用：保持上次选择的官方插件
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /官方插件/ })).toHaveAttribute("aria-selected", "true");
    });
    expect(screen.getByRole("tab", { name: /已安装插件/ })).toHaveAttribute("aria-selected", "false");
    // 切回已安装插件 → 同样记住
    await user.click(screen.getByRole("tab", { name: /已安装插件/ }));
    await waitFor(() => {
      expect(localStorage.getItem("dshpm-plugin-scope-v2")).toBe("third");
    });
  });

  it("停用中的官方插件点开关直接启用（不弹确认）", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("@michengai/dsh-codex-ui")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("tab", { name: /官方插件/ }));
    await waitFor(() => {
      expect(screen.getAllByRole("switch").length).toBe(3);
    });
    // 第三条 switch（experimental-x）默认停用 → 打开启用
    await user.click(screen.getAllByRole("switch")[2]);
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_official_plugin_enabled_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
        rowId: "experimental-x",
        moduleName: "@deepseek-ai/dsh-experimental-x",
        enabled: true,
      });
    });
    expect(screen.queryByText(/停用官方插件/)).not.toBeInTheDocument();
  });

  it("未启用的官方组合包也会列出，点组合包开关可整包启用；基础包锁定", async () => {
    mockInvoke.mockImplementation(mockOfficialWithDisabledBundle);
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("@michengai/dsh-codex-ui")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("tab", { name: /官方插件/ }));
    await waitFor(() => {
      expect(screen.getByText("dsh-experimental-auto-review")).toBeInTheDocument();
    });
    // 基础包开关锁定
    expect(screen.getByLabelText("启停官方组合包 dsh-base")).toBeDisabled();
    // 未启用组合包：行开关禁用，但整包开关可用
    expect(screen.getByLabelText("启停官方组合包 dsh-experimental-auto-review")).toBeEnabled();
    await user.click(screen.getByLabelText("启停官方组合包 dsh-experimental-auto-review"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_official_bundle_enabled_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
        bundle: "@deepseek-ai/dsh-experimental-auto-review",
        enabled: true,
      });
    });
  });

  it("点未启用组合包里的插件开关：确认后一次开启组合包并启用该插件", async () => {
    mockInvoke.mockImplementation(mockOfficialWithDisabledBundle);
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("@michengai/dsh-codex-ui")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("tab", { name: /官方插件/ }));
    await waitFor(() => {
      expect(screen.getByText("dsh-experimental-auto-review")).toBeInTheDocument();
    });
    // switches 顺序：base 包、timer 行、auto-review 包、auto-review 行
    await user.click(screen.getAllByRole("switch")[3]);
    expect(await screen.findByText("启用官方插件「auto-review」？")).toBeInTheDocument();
    await user.click(screen.getByText("确认启用"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_official_plugin_enabled_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
        rowId: "auto-review",
        moduleName: "@deepseek-ai/dsh-experimental-auto-review",
        enabled: true,
      });
    });
  });

  it("启用中的官方插件点开关先确认，再写停用", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("@michengai/dsh-codex-ui")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("tab", { name: /官方插件/ }));
    await waitFor(() => {
      expect(screen.getAllByRole("switch").length).toBe(3);
    });
    await user.click(screen.getAllByRole("switch")[1]);
    expect(await screen.findByText("停用官方插件「timer」？")).toBeInTheDocument();
    // 未确认前不写盘
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "set_official_plugin_enabled_cmd",
      expect.objectContaining({ rowId: "timer" }),
    );
    await user.click(screen.getByText("确认停用"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_official_plugin_enabled_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
        rowId: "timer",
        moduleName: "@deepseek-ai/cordis-plugin-timer",
        enabled: false,
      });
    });
  });
});

describe("重命名 Profile", () => {
  it("行内 ✏ → 弹窗 → 确认：调用 rename_profile_cmd 并迁移排序 key 与选中", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "rename_profile_cmd") {
        return Promise.resolve("C:\\Users\\test\\.dsh\\profiles\\web2");
      }
      return mockAllDefault(cmd);
    });
    localStorage.setItem(
      "dshpm-prof-order",
      JSON.stringify(["web::C:\\Users\\test\\.dsh\\profiles", "headless::C:\\Users\\test\\.dsh\\profiles"]),
    );
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("web")).toBeInTheDocument();
    });
    await user.click(screen.getByTitle("重命名 profile「web」"));
    const input = screen.getByDisplayValue("web");
    await user.clear(input);
    await user.type(input, "web2");
    await user.click(screen.getByText("确认重命名"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("rename_profile_cmd", {
        envId: "global",
        oldName: "web",
        newName: "web2",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      });
    });
    // 排序 key 迁移（原位置不变），toast 提示
    await waitFor(() => {
      const order = JSON.parse(localStorage.getItem("dshpm-prof-order")!);
      expect(order).toContain("web2::C:\\Users\\test\\.dsh\\profiles");
      expect(order).not.toContain("web::C:\\Users\\test\\.dsh\\profiles");
      expect(order).toContain("headless::C:\\Users\\test\\.dsh\\profiles");
    });
    expect(await screen.findByText(/已重命名：web → web2/)).toBeInTheDocument();
  });

  it("desktop 行不显示重命名按钮（官方桌面专属）", async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("web")).toBeInTheDocument();
    });
    expect(screen.queryByTitle("重命名 profile「web」")).toBeInTheDocument();
    expect(screen.queryByTitle(/重命名 profile「desktop」/)).not.toBeInTheDocument();
  });
});

describe("bundles 残留条目与文件缺失扫描", () => {
  it("已安装插件：清单里有但文件已删的条目仍显示并标记「文件缺失」", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_plugins") {
        return Promise.resolve([
          {
            name: "@local/ghost-bundle",
            spec: "仅 bundles 清单",
            isBundle: true,
            compatible: null,
            incompatibleReason: null,
            isDisabled: false,
            filesMissing: true,
          },
        ]);
      }
      return mockAllDefault(cmd);
    });
    render(<App />);
    expect(await screen.findByText("@local/ghost-bundle")).toBeInTheDocument();
    expect(screen.getByText("仅 bundles 清单")).toBeInTheDocument();
    expect(screen.getByText("文件缺失")).toBeInTheDocument();
  });

  it("官方插件：bundles 有记录但组合包文件缺失时仍可扫到，并可确认移除残留条目", async () => {
    const user = userEvent.setup();
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_official_plugins") {
        return Promise.resolve([
          ...mockOfficialPlugins,
          {
            id: "@deepseek-ai/dsh-ghost-bundle",
            name: "dsh-ghost-bundle",
            bundle: "@deepseek-ai/dsh-ghost-bundle",
            disabled: false,
            builtinDisabled: false,
            kind: "bundle",
            bundleEnabled: true,
            locked: false,
            filesMissing: true,
          },
        ]);
      }
      if (cmd === "set_official_bundle_enabled_cmd") return Promise.resolve(null);
      return mockAllDefault(cmd);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("@michengai/dsh-codex-ui")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("tab", { name: /官方插件/ }));
    expect(await screen.findByText("dsh-ghost-bundle")).toBeInTheDocument();
    expect(screen.getByText("文件缺失")).toBeInTheDocument();
    expect(screen.getByText(/组合包文件缺失，无法读取插件行/)).toBeInTheDocument();
    await user.click(screen.getByRole("switch", { name: "启停官方组合包 dsh-ghost-bundle" }));
    expect(await screen.findByText(/移除缺失组合包「dsh-ghost-bundle」的残留条目/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "确认移除" }));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_official_bundle_enabled_cmd", {
        envId: "global",
        profile: "web",
        profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
        bundle: "@deepseek-ai/dsh-ghost-bundle",
        enabled: false,
      });
    });
  });
});
