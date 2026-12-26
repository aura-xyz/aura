import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("../store", () => ({
  useStore: () => ({ activeId: "s1" }),
}));

vi.mock("../components/McpResourcePanel", () => ({ default: () => null }));
vi.mock("../components/McpPromptPanel", () => ({ default: () => null }));

vi.mock("../lib/mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/mcp")>();
  return {
    ...actual,
    listServers: vi.fn(),
    addServer: vi.fn(),
    updateServer: vi.fn(),
    removeServer: vi.fn(),
    setServerEnabled: vi.fn(),
    getServerStatus: vi.fn(),
    rescanTools: vi.fn(),
    testConnect: vi.fn(),
  };
});

import {
  addServer,
  getServerStatus,
  listServers,
  removeServer,
  rescanTools,
  setServerEnabled,
  testConnect,
  type McpServerView,
  type McpStatusView,
} from "../lib/mcp";
import McpPage from "./McpPage";

function server(over: Partial<McpServerView> = {}): McpServerView {
  return {
    id: 1,
    name: "Files",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/work"],
    enabled: true,
    status: "running",
    status_reason: null,
    tool_count: 3,
    workspaces: [],
    policy: { trust_level: "strict", auto_reconnect: false, tool_limit: 50, concurrent: false },
    remote: { server_url: "", auth_mode: "none", oauth_client_id: "" },
    has_token: false,
    ...over,
  };
}

const STATUS: McpStatusView = {
  status: "running",
  reason: null,
  stderr: ["warn line"],
  tool_count: 1,
  tools: [
    {
      name: "read_file",
      external_name: "mcp_files_read_file",
      description: "读取文件",
      schema: null,
      annotations: null,
    },
  ],
  capabilities: {
    protocol_version: "2024-11-05",
    server_name: "files",
    server_version: "1.0.0",
    tools: true,
    tools_list_changed: false,
    resources: false,
    resources_subscribe: false,
    prompts: false,
    prompts_list_changed: false,
    sampling: false,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listServers).mockResolvedValue([server()]);
  vi.mocked(setServerEnabled).mockResolvedValue(server({ enabled: false }));
  vi.mocked(removeServer).mockResolvedValue(undefined);
  vi.mocked(addServer).mockResolvedValue(server());
  vi.mocked(getServerStatus).mockResolvedValue(STATUS);
  vi.mocked(rescanTools).mockResolvedValue(server());
  vi.mocked(testConnect).mockResolvedValue({
    ok: true,
    tool_count: 2,
    error: null,
    stderr: [],
  });
});

describe("McpPage 列表与启停", () => {
  it("展示简化后的服务器列表（名称、状态、工具数），不直接暴露命令", async () => {
    render(<McpPage onClose={vi.fn()} />);
    expect(await screen.findByText("Files")).toBeInTheDocument();
    expect(screen.getByText("已连接")).toBeInTheDocument();
    expect(screen.getByText("3 个可用工具")).toBeInTheDocument();
    expect(screen.queryByText(/server-filesystem/)).toBeNull();
  });

  it("一键启停调用 setServerEnabled 并刷新", async () => {
    render(<McpPage onClose={vi.fn()} />);
    const sw = await screen.findByRole("switch", { name: "启用 Files" });
    await userEvent.click(sw);
    expect(setServerEnabled).toHaveBeenCalledWith(1, false);
    await waitFor(() => expect(listServers).toHaveBeenCalledTimes(2));
  });

  it("删除需二次确认，取消不调用，确认后才删除", async () => {
    render(<McpPage onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "删除 Files" }));
    expect(screen.getByText("删除服务器「Files」？")).toBeInTheDocument();
    expect(removeServer).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(removeServer).toHaveBeenCalledWith(1);
    await waitFor(() => expect(listServers).toHaveBeenCalledTimes(2));
  });

  it("删除确认框点取消不删除", async () => {
    render(<McpPage onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "删除 Files" }));
    await userEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(removeServer).not.toHaveBeenCalled();
    expect(screen.queryByText("删除服务器「Files」？")).toBeNull();
  });
});

async function chooseOption(name: string, label: string) {
  await userEvent.click(screen.getByLabelText(name));
  await userEvent.click(screen.getByRole("option", { name: label }));
}

describe("McpPage 添加表单", () => {
  async function openAdd() {
    render(<McpPage onClose={vi.fn()} />);
    await screen.findByText("Files");
    await userEvent.click(screen.getByRole("button", { name: "添加服务器" }));
    expect(screen.getByText("添加 MCP 服务器")).toBeInTheDocument();
  }

  it("常用项前置，高级配置折叠；展开后可填参数与环境变量并提交", async () => {
    await openAdd();
    // 常用项默认可见
    expect(screen.getByLabelText("名称")).toBeInTheDocument();
    expect(screen.getByLabelText("连接方式")).toBeInTheDocument();
    expect(screen.getByLabelText("启动命令")).toBeInTheDocument();

    const details = screen.getByText("高级设置").closest("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(screen.getByText("高级设置"));
    expect(details.open).toBe(true);

    await userEvent.type(screen.getByLabelText("名称"), "Search");
    await userEvent.type(screen.getByLabelText("启动命令"), "npx");
    await userEvent.type(
      screen.getByLabelText("参数（每行一个）"),
      "-y\n@modelcontextprotocol/server-fetch",
    );
    await userEvent.type(
      screen.getByLabelText(/环境变量/),
      "TOKEN=abc\n# comment\nBAD",
    );
    await userEvent.click(screen.getByRole("button", { name: "添加" }));

    expect(addServer).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Search",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-fetch"],
        env: { TOKEN: "abc" },
        workspaces: [],
        remote: { server_url: "", auth_mode: "none", oauth_client_id: "" },
      }),
    );
  });

  it("试连显示连接结果", async () => {
    await openAdd();
    await userEvent.type(screen.getByLabelText("名称"), "Search");
    await userEvent.type(screen.getByLabelText("启动命令"), "npx");
    await userEvent.click(screen.getByRole("button", { name: "试连" }));
    expect(await screen.findByText("连接成功，发现 2 个工具")).toBeInTheDocument();
    expect(testConnect).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Search", command: "npx" }),
    );
  });

  it("切换为远程服务后只需填服务器地址即可添加，且不展示试连可用", async () => {
    await openAdd();
    await userEvent.type(screen.getByLabelText("名称"), "Remote");
    await chooseOption("连接方式", "远程服务（通过网址连接）");
    expect(screen.queryByLabelText("启动命令")).toBeNull();
    await userEvent.type(
      screen.getByLabelText("服务器地址"),
      "https://mcp.example.com/mcp",
    );
    expect(screen.getByRole("button", { name: "试连" })).toBeDisabled();

    fireEvent.click(screen.getByText("高级设置"));
    expect(screen.getByLabelText("认证方式")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(addServer).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Remote",
        command: "",
        remote: expect.objectContaining({
          server_url: "https://mcp.example.com/mcp",
        }),
      }),
    );
  });

  it("选择「已信任」保存前弹出二次确认，取消不提交，确认后才提交", async () => {
    await openAdd();
    await userEvent.type(screen.getByLabelText("名称"), "Search");
    await userEvent.type(screen.getByLabelText("启动命令"), "npx");
    await chooseOption("信任等级", "已信任");
    await userEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(addServer).not.toHaveBeenCalled();
    const confirm = screen.getByTestId("mcp-trust-confirm");
    expect(within(confirm).getByText("放宽为「已信任」？")).toBeInTheDocument();

    await userEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(addServer).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "添加" }));
    await userEvent.click(
      within(screen.getByTestId("mcp-trust-confirm")).getByRole("button", {
        name: "仍然放宽",
      }),
    );
    expect(addServer).toHaveBeenCalledWith(
      expect.objectContaining({
        policy: expect.objectContaining({ trust_level: "trusted" }),
      }),
    );
  });
});

describe("McpPage 详情抽屉", () => {
  it("工具清单在前，连接与协议信息折叠在高级信息中", async () => {
    render(<McpPage onClose={vi.fn()} />);
    await userEvent.click(await screen.findByText("Files"));
    expect(await screen.findByText("可用工具")).toBeInTheDocument();
    expect(screen.getByText("mcp_files_read_file")).toBeInTheDocument();

    const advanced = screen
      .getByText("高级信息（连接与诊断）")
      .closest("details")!;
    expect(advanced.open).toBe(false);
    expect(screen.getByText("协议与能力").closest("details")).toBe(advanced);
    fireEvent.click(screen.getByText("高级信息（连接与诊断）"));
    expect(advanced.open).toBe(true);
    expect(screen.getByText("启动命令")).toBeInTheDocument();
    expect(screen.getByText("协议与能力")).toBeInTheDocument();
    expect(screen.getByText("2024-11-05 · files 1.0.0")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "重扫工具" }));
    expect(rescanTools).toHaveBeenCalledWith(1);
  });
});
