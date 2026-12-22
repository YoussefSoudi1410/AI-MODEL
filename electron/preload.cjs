const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("studioDesktop", {
  isDesktop: true,
  platform: process.platform,
});
