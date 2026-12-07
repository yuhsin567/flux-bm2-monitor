# FLUX beamo II 即時系統監控儀表板

跨平台（**Windows / macOS / Linux**）、零外部相依的本機網頁監控工具，專為 **FLUX beamo II** 設計。不干擾正常加工，即可透過電腦或手機監看感測器數據、機內鏡頭畫面與遠端散熱控制。

## 主要功能

- **即時感測與水溫警報**：每 1.5 秒讀取水箱溫度、水流頻率、氣流速度、門蓋鎖、火焰偵測、雷射功率與管時數；可自訂警戒／危險水溫並發出音效與桌面通知，支援匯出 CSV。
- **機內鏡頭監看（免直視雷射光）**：透過獨立 `/ws/camera` 通道讀取上蓋 8MP 鏡頭，支援 **1 / 3 / 5 秒定時拍**、**即時串流 (Streaming)**、**流暢 (640×480)／高畫質原圖** 一鍵切換、全螢幕放大與快照下載。
- **加工與遠端硬體控制**：支援暫停／繼續／中止加工；待機時可遠端開關水冷、抽風、氣泵、紅光定位、一鍵定時散熱，並支援 XYZ 步進微調與 **XYZ 防撞警戒線**（預設 `X: 0~355`, `Y: 0~240`, `Z: 1~25 mm`）。
- **跨平台自動銜接後端**：若 Beam Studio 已開啟會自動共用其 `flux_api`；未開啟則自動背景啟動。

---

## 系統需求

- **Node.js 22 以上**（使用內建 `WebSocket`，無需 `npm install`）
- 本機已安裝 **Beam Studio**（或自行執行 `fluxghost`）

---

## 啟動方式（Windows / macOS / Linux）

### Windows
- **啟動**：雙擊 `start.bat`（自動開啟 `http://127.0.0.1:3721`）
- **關閉**：雙擊 `stop.bat`（或在終端機按 `Ctrl + C`）

### macOS / Linux
首次執行先賦予腳本權限：
```bash
chmod +x start.sh stop.sh
```
- **啟動**：`./start.sh`（或直接 `node server.mjs`）
- **關閉**：`./stop.sh`（或在終端機按 `Ctrl + C`）

### 進階環境變數（選用）
若 Beam Studio 安裝在非預設路徑，或在無介面 Linux / Docker 單獨跑 `fluxghost`：
```bash
# 指定儀表板埠號（預設 3721）
PORT=3721 node server.mjs

# 直接連線已啟動的 fluxghost / flux_api 埠號
FLUX_API_PORT=8000 node server.mjs

# 手動指定 flux_api 執行檔路徑
FLUX_API_PATH="/path/to/flux_api" node server.mjs
```

---

## 快速使用說明

1. **機內鏡頭監看**：預設關閉（零額外負載）。按「📷 開啟鏡頭監看」預設為 **3 秒定時＋流暢畫質**；需要更順可切「⚡ 切換即時串流」，要看細節可切「✨ 高畫質原圖」或點圖片全螢幕放大。
2. **遠端硬體控制與防撞警戒線**：點擊任一控制項會自動進入維護模式（加工中自動鎖定）。可在步進拉桿下方調整 **🛡️ 防撞警戒線** 範圍。**操作完畢請按「結束控制模式」**，將控制權釋放給 Beam Studio。
3. **水溫警報**：在「警示門檻與通知設定」修改警戒／危險溫度並儲存（設定存於 `data/settings.json`）。

---

## 讓區網其他裝置（手機／平板／其他電腦）連線

本服務預設監聽 `0.0.0.0:3721`，所有同區網裝置共用後端快取，**多人同時開啟也不會增加機台負擔**。

### 步驟 1：確認在同一區網
確認手機／平板與啟動本程式的電腦連在**同一個 Wi-Fi / 路由器**下。

### 步驟 2：查看區網網址
啟動 `server.mjs` 時，終端機會自動列出本機的區網位址，例如：
```text
本機開啟：http://127.0.0.1:3721
區網開啟：http://192.168.0.x:3721
```
在手機或另一台電腦的瀏覽器輸入 `http://192.168.0.x:3721` 即可監看（請換成實際顯示的 IP）。

> **小技巧**：手機瀏覽器開啟後可選擇「加入主畫面」，就能像原生監控 App 一樣一鍵開啟。

### 步驟 3：若無法連線，放行防火牆 Port 3721
- **Windows**：
  - 首次啟動若跳出 Windows 防火牆提示，請勾選「私人網路」並按**允許存取**。
  - 若仍連不上，以系統管理員身分開啟 PowerShell 執行：
    ```powershell
    New-NetFirewallRule -DisplayName "FLUX Monitor 3721" -Direction Inbound -Protocol TCP -LocalPort 3721 -Action Allow
    ```
- **macOS**：前往「系統設定 → 網路 → 防火牆 → 選項」，允許 `node` 接收連入連線。
- **Linux (UFW)**：
  ```bash
  sudo ufw allow 3721/tcp
  ```

---

## 檔案說明

| 檔案 | 說明 |
| :--- | :--- |
| `server.mjs` | 跨平台後端服務（偵測 `flux_api`、輪詢感測器、管理鏡頭與防撞攔截、SSE 推播） |
| `public/index.html` | 儀表板網頁介面 |
| `start.bat` / `stop.bat` | Windows 啟動／關閉腳本 |
| `start.sh` / `stop.sh` | macOS / Linux 啟動／關閉腳本 |
| `data/monitor_rsa.pem` | 自動產生的機台配對用 RSA 金鑰 |
| `data/settings.json` | 警示門檻與 XYZ 警戒線設定 |

---

## 實測環境與相容性備註

- **適用硬體**：FLUX **beamo II**（機型代碼 `fbm2`）
- **實測韌體版本**：**v6.5.3**
- 其他使用 Beam Studio `flux_api` 的 FLUX 機型理論上可相容基本感測與鏡頭監看，但遠端硬體控制指令、機械原點與 XYZ 警戒線範圍需依實際機型微調。
