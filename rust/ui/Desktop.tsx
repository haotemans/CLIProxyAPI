import { mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { DesktopServer } from "cpa-desktop";
import { App } from "./App";

const serviceOrigin = signal("");
const serviceReady = signal(false);
const serviceError = signal("");

void DesktopServer.start()
  .then((origin) => { serviceOrigin.set(origin); serviceReady.set(true); })
  .catch((cause) => serviceError.set(cause instanceof Error ? cause.message : "无法启动本地 Rust 服务。"));

mount(() => <Window id="main"><App serviceOrigin={serviceOrigin} serviceReady={serviceReady} serviceError={serviceError} /></Window>);
