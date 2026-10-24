import { useEffect, useId, useState } from "react";
import { Link, Trash2, Unplug } from "lucide-react";
import { useMcpStore } from "../state/mcpStore";
import type { McpConnectionStatus } from "../mcp/client";
import "./mcpSettings.css";

const STATUS_LABELS: Record<McpConnectionStatus, string> = {
  disabled: "未启用",
  "permission-required": "需要浏览器授权",
  connecting: "正在连接",
  connected: "已连接",
  reconnecting: "等待本机服务",
  error: "连接被拒绝",
};

export function McpSettingsPane() {
  const preferences = useMcpStore((state) => state.preferences);
  const status = useMcpStore((state) => state.status);
  const error = useMcpStore((state) => state.error);
  const [url, setUrl] = useState(preferences.url);
  const [token, setToken] = useState(preferences.token);
  const [inputError, setInputError] = useState<string | null>(null);
  const urlId = useId();
  const tokenId = useId();
  const enabledId = useId();

  useEffect(() => {
    setUrl(preferences.url);
    setToken(preferences.token);
  }, [preferences.url, preferences.token]);

  const connect = () => {
    try {
      setInputError(null);
      useMcpStore.getState().requestConnect(url, token);
    } catch (cause) {
      setInputError(cause instanceof Error ? cause.message : "连接配置无效。");
    }
  };

  return <section className="settings-section">
    <h3>MCP</h3>
    <div className="setting-row">
      <div className="setting-copy"><label htmlFor={enabledId}>允许 MCP 连接</label></div>
      <div className="setting-control">
        <input
          className="setting-checkbox"
          id={enabledId}
          type="checkbox"
          checked={preferences.enabled}
          onChange={(event) => {
            if (event.target.checked) connect();
            else useMcpStore.getState().disconnect();
          }}
        />
      </div>
    </div>
    <div className="setting-row setting-row--stacked">
      <div className="setting-copy"><label htmlFor={urlId}>本机服务地址</label></div>
      <div className="setting-control">
        <input className="mcp-setting-input mono" id={urlId} value={url} spellCheck={false}
          onChange={(event) => setUrl(event.target.value)} autoComplete="off" />
      </div>
    </div>
    <div className="setting-row setting-row--stacked">
      <div className="setting-copy"><label htmlFor={tokenId}>配对令牌</label></div>
      <div className="setting-control">
        <input className="mcp-setting-input mono" id={tokenId} type="password" value={token}
          onChange={(event) => setToken(event.target.value)} autoComplete="off" spellCheck={false} />
      </div>
    </div>
    <dl className="settings-facts mcp-connection-facts">
      <div><dt>连接状态</dt><dd role="status">{STATUS_LABELS[status]}</dd></div>
      <div><dt>配对后权限</dt><dd>自动执行地图查询与编辑</dd></div>
      <div><dt>保存策略</dt><dd>沿用当前自动保存设置</dd></div>
    </dl>
    {inputError || error ? <p className="settings-error" role="alert">{inputError ?? error}</p> : null}
    <div className="settings-actions mcp-connection-actions">
      <button className="primary-command" type="button" disabled={!token.trim() || status === "connecting"}
        onClick={connect}><Link size={15} />{preferences.token ? "连接" : "连接并配对"}</button>
      <button className="secondary-command" type="button" disabled={!preferences.enabled}
        onClick={() => useMcpStore.getState().disconnect()}><Unplug size={15} />断开</button>
      <button className="secondary-command" type="button" disabled={!preferences.token && !token}
        onClick={() => {
          useMcpStore.getState().forget();
          setToken("");
          setInputError(null);
        }}><Trash2 size={15} />忘记配对</button>
    </div>
  </section>;
}
