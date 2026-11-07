import { useEffect, useId, useState } from "react";
import { Link, Trash2, Unplug, Info } from "lucide-react";
import { useMcpStore } from "../state/mcpStore";
import "./mcpSettings.css";

export function McpSettingsPane() {
  const preferences = useMcpStore((state) => state.preferences);
  const status = useMcpStore((state) => state.status);
  const error = useMcpStore((state) => state.error);
  const [url, setUrl] = useState(preferences.url);
  const [token, setToken] = useState(preferences.token);
  const [inputError, setInputError] = useState<string | null>(null);
  const switchId = useId();
  const urlId = useId();
  const tokenId = useId();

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
    <h3>MCP 连接设置</h3>

    <div className="setting-row">
      <div className="setting-copy">
        <label htmlFor={switchId}>使用 MCP</label>
        <small>开启后可连接本机 MCP 服务，由外部工具读取和编辑当前地图；关闭时不建立任何连接</small>
      </div>
      <div className="setting-control">
        <input
          className="setting-checkbox"
          id={switchId}
          type="checkbox"
          checked={preferences.switchedOn}
          onChange={(event) => {
            setInputError(null);
            useMcpStore.getState().setSwitchedOn(event.target.checked);
          }}
        />
      </div>
    </div>

    {preferences.switchedOn ? <>
      <div className="setting-row setting-row--stacked">
        <div className="setting-copy">
          <label htmlFor={urlId}>本机服务地址</label>
          <small className="setting-hint">默认地址已填写，如需修改请参考服务端配置</small>
        </div>
        <div className="setting-control">
          <input
            className="mcp-setting-input mono"
            id={urlId}
            value={url}
            spellCheck={false}
            onChange={(event) => setUrl(event.target.value)}
            autoComplete="off"
            placeholder="ws://127.0.0.1:8765"
          />
        </div>
      </div>

      <div className="setting-row setting-row--stacked">
        <div className="setting-copy">
          <label htmlFor={tokenId}>配对令牌</label>
          <small className="setting-hint">
            首次连接时，请在服务端运行：<code className="inline-code">calabiyau-map-engine-mcp get-token</code>
          </small>
        </div>
        <div className="setting-control">
          <input
            className="mcp-setting-input mono"
            id={tokenId}
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            placeholder="粘贴从服务端获取的令牌"
          />
        </div>
      </div>

      {inputError || error ? (
        <div className="mcp-error-notice">
          <Info size={14} />
          <span>{inputError ?? error}</span>
        </div>
      ) : null}

      <div className="settings-actions mcp-connection-actions">
        <button
          className="primary-command"
          type="button"
          disabled={!token.trim() || status === "connecting"}
          onClick={connect}
        >
          <Link size={15} />{preferences.token ? "连接" : "连接并配对"}
        </button>
        <button
          className="secondary-command"
          type="button"
          disabled={!preferences.enabled}
          onClick={() => useMcpStore.getState().disconnect()}
        >
          <Unplug size={15} />断开
        </button>
        <button
          className="secondary-command"
          type="button"
          disabled={!preferences.token && !token}
          onClick={() => {
            useMcpStore.getState().forget();
            setToken("");
            setInputError(null);
          }}
        >
          <Trash2 size={15} />忘记配对
        </button>
      </div>
    </> : null}
  </section>;
}
