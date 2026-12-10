import { useState } from "react";
import { Download, KeyRound, UserRound } from "lucide-react";
import { Modal } from "./Dialogs";
import codexScript from "../launchers/Start-Codex.ps1?raw";
import antigravityScript from "../launchers/Start-Antigravity.ps1?raw";

export type ClientLauncher = "codex" | "antigravity";
export interface LauncherSelection {
  client: ClientLauncher;
  mode: "account" | "api-key";
  profile?: string;
}
const profilePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export function LaunchDialog({ client, close, onDownload }: { client: ClientLauncher; close: () => void; onDownload: (selection: LauncherSelection) => void }) {
  const codex = client === "codex";
  const [mode, setMode] = useState<"account" | "api-key">("account");
  const [profile, setProfile] = useState("personal");
  const name = codex ? "Codex" : "Antigravity CLI";
  const filename = codex ? `RouteDeck-Codex-${mode}.ps1` : `RouteDeck-Antigravity-${mode}.ps1`;
  const valid = !codex || profilePattern.test(profile);
  const launchCommand = `.\\${filename}${codex && valid ? ` -ProfileName ${profile}` : ""}`;
  function download() {
    if (!valid) return;
    const source = (codex ? codexScript : antigravityScript)
      .replace("[string] $Mode = 'account'", `[string] $Mode = '${mode}'`);
    const url = URL.createObjectURL(new Blob([source], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    onDownload({ client, mode, profile: codex ? profile : undefined });
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <Modal id="client-launch-dialog" titleId="client-launch-title" title={`启动 ${name}`} close={close}>
    <div className="launcher-content">
      <p className="muted">Windows · 先安装官方 CLI，再在 PowerShell 运行启动文件。</p>
      <div className="output-choices" role="group" aria-label="登录方式">
        <button type="button" aria-pressed={mode === "account"} onClick={() => setMode("account")}><UserRound aria-hidden="true" /><strong>{codex ? "ChatGPT 账号" : "Google 账号"}</strong></button>
        <button type="button" aria-pressed={mode === "api-key"} onClick={() => setMode("api-key")}><KeyRound aria-hidden="true" /><strong>API Key</strong></button>
      </div>
      {codex ? <>
        <label className="connection-account">独立配置名
          <input id="launch-profile" value={profile} maxLength={32} onChange={event => setProfile(event.target.value)} aria-invalid={!valid} aria-describedby="profile-help" />
        </label>
        <p id="profile-help" className="hint">{valid ? "不同名字用不同目录；不会改动默认 Codex 登录。" : "请以英文字母或数字开头，只用字母、数字、短横线或下划线。"}</p>
        <p className="hint">{mode === "account" ? "首次在官方登录页选账号，不会从 RouteDeck 导出已有凭据。" : "在终端隐藏输入 OpenAI API Key。Codex 会把登录信息存入该配置的本地 auth.json。"}</p>
      </> : <>
        <p className="hint">{mode === "account" ? "使用官方 Google 登录，沿用客户端共享登录，不支持隔离多开。" : "先按官方说明将 CLI 的 modelProvider 设为 gemini，再在终端隐藏输入 Gemini API Key。RouteDeck 不会修改官方配置。"}</p>
        <a href="https://antigravity.google/docs/install/?tab=cli#using-a-gemini-api-key" target="_blank" rel="noreferrer">官方登录与 API Key 说明</a>
      </>}
      <label className="connection-account">在保存文件的目录运行
        <input id="launch-command" readOnly value={valid ? launchCommand : ""} />
      </label>
      <button type="button" className="secondary" disabled={!valid} onClick={download}><Download size={17} aria-hidden="true" /> 下载启动脚本</button>
    </div>
  </Modal>;
}
