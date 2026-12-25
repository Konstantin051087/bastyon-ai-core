import {
  App,
  Plugin,
  Notice,
  Setting,
  PluginSettingTab,
  Modal,
} from "obsidian";
import { SocksProxyAgent } from "socks-proxy-agent";

interface MediaItem {
  type: "photo" | "video" | "document";
  url: string;
  name?: string;
  localFilePath?: string;
  base64?: string;
  mimeType?: string;
  externalUrl?: string;
}

interface TelegramPluginSettings {
  botToken: string;
  channelUsername: string;
  channelType: "public" | "private";
  postsLimit: number;
  outputFolder: string;
  autoSync: boolean;
  syncInterval: number;
  isRunning: boolean;
  proxyEnabled: boolean;
  proxyHost: string;
  proxyPort: number;
  proxyType: "socks5" | "http";
  showDiagnostics: boolean;
  pythonScriptPath: string;
  apiId: string;
  apiHash: string;
  downloadPhotos: boolean;
  downloadVideos: boolean;
  maxFileSizeMb: number;
  // === НОВЫЕ: интеграция с n8n ===
  n8nEnabled: boolean;
  n8nWebhookUrl: string;
  n8nApiKey: string;
  autoPublish: boolean;
  retryOnFail: boolean;
  maxRetries: number;
  // === Bastyon ===
  bastyonAddress: string; // Адрес Bastyon (P...)
  encryptedWif: string; // Зашифрованный WIF ключ
  encryptionKey: string; // Ключ шифрования (64 hex)
  bastyonRpcUrl: string; // URL RPC ноды Bastyon
  // === История загрузок ===
  downloadedPostIds: string[];
}

const DEFAULT_SETTINGS: TelegramPluginSettings = {
  botToken: "",
  channelUsername: "",
  channelType: "public",
  postsLimit: 10,
  outputFolder: "01_Inbox",
  autoSync: false,
  syncInterval: 60,
  isRunning: false,
  proxyEnabled: false,
  proxyHost: "127.0.0.1",
  proxyPort: 9050,
  proxyType: "socks5",
  showDiagnostics: true,
  pythonScriptPath: "",
  apiId: "",
  apiHash: "",
  downloadPhotos: true,
  downloadVideos: false,
  maxFileSizeMb: 50,
  // === НОВЫЕ: интеграция с n8n ===
  n8nEnabled: false,
  n8nWebhookUrl: "",
  n8nApiKey: "",
  autoPublish: true,
  retryOnFail: true,
  maxRetries: 3,
  // === Bastyon ===
  encryptionKey: "",
  bastyonAddress: "",
  encryptedWif: "",
  bastyonRpcUrl: "http://135.181.196.243:38081/public/",
  // === История загрузок ===
  downloadedPostIds: [],
};

export default class TelegramToObsidianPlugin extends Plugin {
  settings: TelegramPluginSettings;
  syncIntervalId: number | null = null;

  async onload() {
    await this.loadSettings();

    this.addCommand({
      id: "fetch-telegram-posts",
      name: "Загрузить посты из Telegram",
      callback: () => this.fetchPosts(),
    });

    this.addCommand({
      id: "stop-telegram-sync",
      name: "Остановить синхронизацию Telegram",
      callback: () => this.stopSync(),
    });

    this.addRibbonIcon("message-circle", "Telegram Sync", () => {
      new TelegramSettingsModal(this.app, this).open();
    });

    this.addSettingTab(new TelegramSettingTab(this.app, this));

    if (this.settings.autoSync && this.settings.isRunning) {
      this.startAutoSync();
    }

    console.log("✅ Telegram to Obsidian плагин загружен");
  }

  async onunload() {
    this.stopSync();
    console.log("🛑 Telegram to Obsidian плагин выгружен");
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async toggleSync() {
    if (this.settings.isRunning) {
      this.stopSync();
    } else {
      this.startAutoSync();
    }
  }

  startAutoSync() {
    if (this.syncIntervalId) {
      clearInterval(this.syncIntervalId);
    }
    this.settings.isRunning = true;
    this.settings.autoSync = true;
    this.saveSettings();

    const intervalMinutes = this.settings.syncInterval;
    this.syncIntervalId = window.setInterval(
      () => {
        console.log(`[Telegram Sync] Автоматическая загрузка постов`);
        this.fetchPosts();
      },
      intervalMinutes * 60 * 1000,
    );

    this.fetchPosts();
    new Notice(`✅ Синхронизация запущена (каждые ${intervalMinutes} мин)`);
  }

  stopSync() {
    if (this.syncIntervalId) {
      clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    this.settings.isRunning = false;
    this.settings.autoSync = false;
    this.saveSettings();
    new Notice("⏹️ Синхронизация остановлена");
  }

  showDiagnostic(title: string, details: string[]): void {
    if (!this.settings.showDiagnostics) return;
    const message = `${title}\n\n${details.join("\n")}`;
    new Notice(message, 10000);
    console.log("[Telegram Sync] ДИАГНОСТИКА:");
    details.forEach((d) => console.log("  ", d));
  }

  async fetchPosts() {
    try {
      if (!this.settings.channelUsername) {
        new Notice("⚠️ Укажите username канала в настройках");
        return;
      }
      if (this.settings.channelType === "private") {
        if (!this.settings.pythonScriptPath) {
          new Notice("⚠️ Укажите путь к Python-скрипту в настройках");
          return;
        }
        if (!this.settings.apiId || !this.settings.apiHash) {
          new Notice("⚠️ Укажите API ID и API Hash в настройках");
          return;
        }
      }

      new Notice("🔄 Загрузка постов из Telegram...");

      let posts;
      if (this.settings.channelType === "public") {
        posts = await this.getPublicChannelPosts();
      } else {
        posts = await this.getPrivateChannelPosts();
      }

      console.log("[Telegram Sync] Получено постов:", posts.length);

      if (posts.length === 0) {
        return;
      }

      let savedCount = 0;
      for (const post of posts) {
        const saved = await this.savePostToObsidian(post);
        if (saved) savedCount++;
      }

      new Notice(`✅ Загружено и сохранено: ${savedCount} постов`);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      console.error("[Telegram Sync] ОШИБКА:", errorMessage);
      new Notice(`❌ Ошибка: ${errorMessage}`);
    }
  }

  async fetchSinglePostByUrl(postUrl: string) {
    try {
      const cleanUrl = postUrl.trim();
      if (!cleanUrl) {
        new Notice("⚠️ Вставьте ссылку на пост из Telegram");
        return;
      }

      // Извлекаем username канала и ID поста из ссылки вида https://t.me
      const match = cleanUrl.match(
        /(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?([^\/\?\s]+)\/(\d+)/i,
      );
      if (!match || match[1].toLowerCase() === "c") {
        new Notice(
          "⚠️ Неверная ссылка. Нужна ссылка на пост из публичного канала (например: https://t.me)",
        );
        return;
      }

      const channelName = match[1];
      const targetPostId = parseInt(match[2], 10);

      new Notice(`🔄 Загрузка поста #${targetPostId} из @${channelName}...`);

      // Загружаем страницу конкретного поста с параметром ?embed=1&mode=tme
      const embedUrl = `https://t.me/${channelName}/${targetPostId}?embed=1&mode=tme`;
      const client = this.createHttpClient(embedUrl);

      const postData = await new Promise<{
        id: number;
        date: string;
        text: string;
        formatted: string;
        views?: number;
        media?: MediaItem[];
      } | null>((resolve, reject) => {
        client
          .get(embedUrl, (res: any) => {
            let data = "";
            res.on("data", (chunk: string) => {
              data += chunk;
            });
            res.on("end", () => {
              try {
                const parser = new DOMParser();
                const doc = parser.parseFromString(data, "text/html");
                const el = doc.querySelector(".tgme_widget_message");

                if (!el) {
                  resolve(null);
                  return;
                }

                const textEl = el.querySelector(".tgme_widget_message_text");
                const text = textEl ? textEl.textContent?.trim() || "" : "";
                const formatted = textEl ? this.htmlToMarkdown(textEl) : "";

                const timeEl = el.querySelector("time");
                const date = timeEl
                  ? timeEl.getAttribute("datetime") || new Date().toISOString()
                  : new Date().toISOString();

                const viewsEl = el.querySelector(".tgme_widget_message_views");
                const viewsText = viewsEl
                  ? viewsEl.textContent?.trim() || ""
                  : "";
                const views =
                  parseInt(
                    viewsText.replace(/\s/g, "").replace(/[^\d]/g, ""),
                  ) || 0;

                const media: MediaItem[] = [];

                el.querySelectorAll(".tgme_widget_message_photo_wrap").forEach(
                  (wrap) => {
                    const style = wrap.getAttribute("style") || "";
                    const m = style.match(
                      /background-image:url\(['"]?(.*?)['"]?\)/,
                    );
                    if (m) media.push({ type: "photo", url: m[1] });
                    const img = wrap.querySelector("img");
                    if (
                      img &&
                      img.src &&
                      !media.find((item) => item.url === img.src)
                    ) {
                      media.push({ type: "photo", url: img.src });
                    }
                  },
                );

                const videoWrap = el.querySelector(
                  ".tgme_widget_message_video_wrap",
                );
                if (videoWrap) {
                  const video = videoWrap.querySelector("video");
                  const source = videoWrap.querySelector("source");
                  const vsrc = (video && video.src) || (source && source.src);
                  if (vsrc) media.push({ type: "video", url: vsrc });
                }

                const roundVideo = el.querySelector(
                  ".tgme_widget_message_roundvideo_wrap video",
                ) as HTMLVideoElement | null;
                if (roundVideo && roundVideo.src) {
                  media.push({ type: "video", url: roundVideo.src });
                }

                const docLink = el.querySelector(
                  ".tgme_widget_message_document_link",
                );
                if (docLink) {
                  const href = docLink.getAttribute("href");
                  const name = docLink.getAttribute("title") || "document";
                  if (href) media.push({ type: "document", url: href, name });
                }

                resolve({
                  id: targetPostId,
                  date,
                  text,
                  formatted,
                  views,
                  media: media.length > 0 ? media : undefined,
                });
              } catch (e) {
                reject(e);
              }
            });
          })
          .on("error", reject);
      });

      if (!postData) {
        new Notice(
          `⚠️ Пост #${targetPostId} не найден (возможно, канал приватный или пост удалён)`,
        );
        return;
      }

      // Временно подставляем имя канала из ссылки для корректных метаданных и отправки в n8n
      const prevChannel = this.settings.channelUsername;
      this.settings.channelUsername = channelName;
      let saved = false;
      try {
        saved = await this.savePostToObsidian(postData);
      } finally {
        this.settings.channelUsername = prevChannel;
      }

      if (saved) {
        new Notice(`✅ Пост #${targetPostId} из @${channelName} сохранён!`);
      } else {
        new Notice(`ℹ️ Пост #${targetPostId} уже существует в папке`);
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      console.error("[Telegram Sync] ОШИБКА одиночного поста:", errorMessage);
      new Notice(`❌ Ошибка: ${errorMessage}`);
    }
  }

  createHttpClient(url: string): any {
    const http = window.require("http");
    const https = window.require("https");
    if (!this.settings.proxyEnabled) {
      return url.startsWith("https") ? https : http;
    }
    const proxyUrl = `socks5://${this.settings.proxyHost}:${this.settings.proxyPort}`;
    console.log(`[Proxy] Инициализация SOCKS5 агента: ${proxyUrl}`);
    const agent = new SocksProxyAgent(proxyUrl);
    return {
      get: (requestUrl: string, callback: Function) => {
        const client = requestUrl.startsWith("https") ? https : http;
        return client.get(requestUrl, { agent }, callback);
      },
    };
  }

  private httpGetBuffer(url: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const client = this.createHttpClient(url);
      client
        .get(url, (res: any) => {
          if (
            res.statusCode &&
            res.statusCode >= 300 &&
            res.statusCode < 400 &&
            res.headers.location
          ) {
            this.httpGetBuffer(res.headers.location)
              .then(resolve)
              .catch(reject);
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          const maxBytes = this.settings.maxFileSizeMb * 1024 * 1024;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              reject(
                new Error(
                  `Файл превышает лимит ${this.settings.maxFileSizeMb} МБ`,
                ),
              );
              res.destroy();
              return;
            }
            chunks.push(Buffer.from(chunk));
          });
          res.on("end", () => resolve(Buffer.concat(chunks)));
          res.on("error", reject);
        })
        .on("error", reject);
    });
  }

  private guessExtension(url: string, type: string): string {
    const clean = url.split("?")[0].toLowerCase();
    for (const ext of ["jpg", "jpeg", "png", "webp", "gif"]) {
      if (clean.endsWith("." + ext)) return ext;
    }
    if (
      clean.endsWith(".mp4") ||
      clean.endsWith(".webm") ||
      clean.endsWith(".mov")
    ) {
      return clean.split(".").pop()!;
    }
    if (type === "photo") return "jpg";
    if (type === "video") return "mp4";
    return "bin";
  }

  htmlToMarkdown(el: Element): string {
    const walk = (node: Node): string => {
      if (node.nodeType === 3) return node.textContent || "";
      if (node.nodeType !== 1) return "";
      const elem = node as Element;
      const tag = elem.tagName.toLowerCase();
      const inner = Array.from(elem.childNodes).map(walk).join("");

      switch (tag) {
        case "b":
        case "strong":
          return inner.trim() ? `**${inner}**` : inner;
        case "i":
        case "em":
          return inner.trim() ? `*${inner}*` : inner;
        case "u":
          return inner.trim() ? `<u>${inner}</u>` : inner;
        case "s":
        case "strike":
        case "del":
          return inner.trim() ? `~~${inner}~~` : inner;
        case "tg-spoiler":
        case "span":
          if (
            elem.classList.contains("spoiler-message") ||
            tag === "tg-spoiler"
          ) {
            return `||${inner}||`;
          }
          return inner;
        case "code":
          return `\`${inner}\``;
        case "pre":
          return `\n\`\`\`\n${inner}\n\`\`\`\n`;
        case "a": {
          const href = elem.getAttribute("href") || "";
          if (!href) return inner;
          if (href.startsWith("tg://")) return inner;
          return `[${inner || href}](${href})`;
        }
        case "blockquote":
          return (
            inner
              .trim()
              .split("\n")
              .map((l) => `> ${l}`)
              .join("\n") + "\n"
          );
        case "br":
          return "\n";
        case "div":
        case "p":
          return inner + "\n";
        default:
          return inner;
      }
    };
    let result = walk(el);
    result = result.replace(/\n{3,}/g, "\n\n").trim();
    return result;
  }

  // === НОВОЕ: отправка поста в n8n ===
  async sendToN8n(post: {
    id: number;
    date: string;
    text: string;
    formatted: string;
    views?: number;
    media?: MediaItem[];
    localPath: string;
  }): Promise<{ success: boolean; txid?: string; error?: string }> {
    const { n8nWebhookUrl, n8nApiKey, retryOnFail, maxRetries } = this.settings;

    if (!n8nWebhookUrl) {
      return { success: false, error: "URL webhook n8n не указан" };
    }

    const payload = {
      event: "new_post",
      source: "telegram",
      channel: this.settings.channelUsername,
      channelType: this.settings.channelType,
      timestamp: new Date().toISOString(),
      post: {
        id: post.id,
        date: post.date,
        text: post.text,
        formatted: post.formatted,
        views: post.views || 0,
        media: post.media || [],
        localPath: post.localPath,
        mediaCount: post.media?.length || 0,
      },
      settings: {
        autoPublish: this.settings.autoPublish,
        publishToBastyon: this.settings.autoPublish,
        encryptionKey: this.settings.encryptionKey || "",
        encryptedWif: this.settings.encryptedWif || "",
        bastyonAddress: this.settings.bastyonAddress || "",
      },
    };

    let attempts = 0;
    const maxAttempts = retryOnFail ? maxRetries : 1;

    while (attempts < maxAttempts) {
      attempts++;
      try {
        console.log(
          `[n8n] Попытка ${attempts}/${maxAttempts}: ${n8nWebhookUrl}`,
        );

        const https = window.require("https");
        const http = window.require("http");
        const url = new URL(n8nWebhookUrl);
        const postData = JSON.stringify(payload);

        const response = await new Promise<any>((resolve, reject) => {
          const makeRequest = (requestUrl: string, redirectCount = 0) => {
            if (redirectCount > 5) {
              reject(new Error("Слишком много редиректов"));
              return;
            }

            const parsedUrl = new URL(requestUrl);
            const client = parsedUrl.protocol === "https:" ? https : http;

            const options = {
              hostname: parsedUrl.hostname,
              port:
                parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
              path: parsedUrl.pathname + parsedUrl.search,
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(postData),
                ...(n8nApiKey ? { "X-API-Key": n8nApiKey } : {}),
              },
              timeout: 90000,
            };

            const req = client.request(options, (res: any) => {
              // Обработка редиректов (301, 302, 307, 308)
              if (
                [301, 302, 307, 308].includes(res.statusCode) &&
                res.headers.location
              ) {
                console.log(
                  `[n8n] Редирект ${res.statusCode} → ${res.headers.location}`,
                );
                const redirectUrl = new URL(
                  res.headers.location,
                  requestUrl,
                ).toString();
                makeRequest(redirectUrl, redirectCount + 1);
                return;
              }

              let data = "";
              res.on("data", (chunk: string) => {
                data += chunk;
              });
              res.on("end", () => {
                try {
                  const json = JSON.parse(data);
                  resolve({ status: res.statusCode, data: json });
                } catch {
                  resolve({ status: res.statusCode, data: data });
                }
              });
            });

            req.on("error", reject);
            req.on("timeout", () => {
              req.destroy();
              reject(new Error("Таймаут запроса"));
            });

            req.write(postData);
            req.end();
          };

          makeRequest(n8nWebhookUrl);
        });

        console.log("[n8n] Ответ:", response);

        if (response.status >= 200 && response.status < 300) {
          return {
            success: true,
            txid: response.data?.txid || response.data?.data?.txid,
          };
        } else {
          throw new Error(
            `HTTP ${response.status}: ${JSON.stringify(response.data)}`,
          );
        }
      } catch (error: any) {
        console.error(`[n8n] Ошибка попытки ${attempts}:`, error.message);

        if (attempts >= maxAttempts) {
          return {
            success: false,
            error: `Не удалось отправить в n8n после ${maxAttempts} попыток: ${error.message}`,
          };
        }

        const delay = Math.pow(2, attempts) * 1000;
        console.log(`[n8n] Ждём ${delay}мс перед повтором...`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }

    return { success: false, error: "Неизвестная ошибка" };
  }

  async getPublicChannelPosts(): Promise<
    Array<{
      id: number;
      date: string;
      text: string;
      formatted: string;
      views?: number;
      media?: MediaItem[];
    }>
  > {
    const { channelUsername, postsLimit } = this.settings;
    const cleanUsername = channelUsername.replace("@", "").trim();
    if (!cleanUsername) {
      throw new Error("Username канала пустой");
    }

    const url = `https://t.me/s/${cleanUsername}`;
    console.log("[Telegram Sync] Запрос к публичному каналу:", url);
    const client = this.createHttpClient(url);

    return new Promise((resolve, reject) => {
      client
        .get(url, (res: any) => {
          let data = "";
          res.on("data", (chunk: string) => {
            data += chunk;
          });
          res.on("end", () => {
            try {
              console.log("[Telegram Sync] Получен HTML, размер:", data.length);

              if (
                data.includes("tgme_icon_error") ||
                data.includes("channel not found")
              ) {
                this.showDiagnostic("❌ Канал не найден", [
                  `URL: ${url}`,
                  "Возможные причины:",
                  "• Канал приватный (нужен Python-скрипт)",
                  "• Username указан неверно",
                  "• Канал удалён или заблокирован",
                ]);
                resolve([]);
                return;
              }

              const parser = new DOMParser();
              const doc = parser.parseFromString(data, "text/html");
              const messageElements = doc.querySelectorAll(
                ".tgme_widget_message",
              );
              console.log(
                "[Telegram Sync] Найдено элементов постов:",
                messageElements.length,
              );

              if (messageElements.length === 0) {
                this.showDiagnostic("⚠️ Посты не найдены на странице", [
                  `URL: ${url}`,
                  "HTML размер:",
                  data.length.toString(),
                ]);
                resolve([]);
                return;
              }

              const posts: Array<{
                id: number;
                date: string;
                text: string;
                formatted: string;
                views?: number;
                media?: MediaItem[];
              }> = [];

              messageElements.forEach((el) => {
                const dataPost = el.getAttribute("data-post");
                if (!dataPost) return;
                const id = parseInt(dataPost.split("/").pop() || "0");

                const textEl = el.querySelector(".tgme_widget_message_text");
                const text = textEl ? textEl.textContent?.trim() || "" : "";
                const formatted = textEl ? this.htmlToMarkdown(textEl) : "";

                const timeEl = el.querySelector("time");
                const date = timeEl
                  ? timeEl.getAttribute("datetime") || new Date().toISOString()
                  : new Date().toISOString();

                const viewsEl = el.querySelector(".tgme_widget_message_views");
                const viewsText = viewsEl
                  ? viewsEl.textContent?.trim() || ""
                  : "";
                const views =
                  parseInt(
                    viewsText.replace(/\s/g, "").replace(/[^\d]/g, ""),
                  ) || 0;

                const media: MediaItem[] = [];

                el.querySelectorAll(".tgme_widget_message_photo_wrap").forEach(
                  (wrap) => {
                    const style = wrap.getAttribute("style") || "";
                    const match = style.match(
                      /background-image:url\(['"]?(.*?)['"]?\)/,
                    );
                    if (match) media.push({ type: "photo", url: match[1] });
                    const img = wrap.querySelector("img");
                    if (
                      img &&
                      img.src &&
                      !media.find((m) => m.url === img.src)
                    ) {
                      media.push({ type: "photo", url: img.src });
                    }
                  },
                );

                const videoWrap = el.querySelector(
                  ".tgme_widget_message_video_wrap",
                );
                if (videoWrap) {
                  const video = videoWrap.querySelector("video");
                  const source = videoWrap.querySelector("source");
                  const vsrc = (video && video.src) || (source && source.src);
                  if (vsrc) media.push({ type: "video", url: vsrc });
                }
                const roundVideo = el.querySelector(
                  ".tgme_widget_message_roundvideo_wrap video",
                ) as HTMLVideoElement | null;
                if (roundVideo && roundVideo.src)
                  media.push({ type: "video", url: roundVideo.src });

                const docLink = el.querySelector(
                  ".tgme_widget_message_document_link",
                );
                if (docLink) {
                  const href = docLink.getAttribute("href");
                  const name = docLink.getAttribute("title") || "document";
                  if (href) media.push({ type: "document", url: href, name });
                }

                posts.push({
                  id,
                  date,
                  text,
                  formatted,
                  views,
                  media: media.length > 0 ? media : undefined,
                });
              });

              console.log("[Telegram Sync] Собрано постов:", posts.length);
              resolve(posts.slice(-postsLimit));
            } catch (e) {
              reject(e);
            }
          });
        })
        .on("error", (err: any) => {
          console.error("[Telegram Sync] Ошибка HTTP:", err);
          this.showDiagnostic("❌ Ошибка подключения", [
            `URL: ${url}`,
            `Ошибка: ${err.message || err}`,
            "Проверьте интернет, прокси, TOR.",
          ]);
          reject(err);
        });
    });
  }

  async getPrivateChannelPosts(): Promise<
    Array<{
      id: number;
      date: string;
      text: string;
      formatted: string;
      views?: number;
      media?: MediaItem[];
    }>
  > {
    const {
      pythonScriptPath,
      apiId,
      apiHash,
      channelUsername,
      outputFolder,
      postsLimit,
    } = this.settings;
    if (!pythonScriptPath) throw new Error("Путь к Python-скрипту не указан");
    if (!apiId || !apiHash) throw new Error("API ID и API Hash не указаны");

    const cleanChannelId = channelUsername.replace("@", "").trim();
    const path = window.require("path");
    const basePath = (this.app.vault.adapter as any).basePath;
    const outputFolderPath = path.join(basePath, outputFolder);

    return new Promise((resolve, reject) => {
      const { exec } = window.require("child_process");
      const command = `python3 "${pythonScriptPath}" ${apiId} "${apiHash}" ${cleanChannelId} "${outputFolderPath}" ${postsLimit}`;
      exec(command, (error: any, stdout: string, stderr: string) => {
        console.log("[Telegram Sync] stdout:", stdout);
        console.log("[Telegram Sync] stderr:", stderr);
        if (error) {
          this.showDiagnostic("❌ Ошибка Python-скрипта", [
            `Сообщение: ${error.message}`,
            `stderr: ${stderr}`,
            "",
            "Запустите команду вручную для авторизации Telethon:",
            `   ${command}`,
          ]);
          reject(new Error(`Ошибка Python-скрипта: ${error.message}`));
          return;
        }
        resolve([]);
      });
    });
  }

  async savePostToObsidian(post: {
    id: number;
    date: string;
    text: string;
    formatted: string;
    views?: number;
    media?: MediaItem[];
  }): Promise<boolean> {
    const { outputFolder, channelUsername, downloadPhotos, downloadVideos } =
      this.settings;
    const fs = window.require("fs");
    const path = window.require("path");

    const folder = this.app.vault.getAbstractFileByPath(outputFolder);
    if (!folder) {
      await this.app.vault.createFolder(outputFolder);
    }

    const postUniqueKey = `${channelUsername.replace("@", "").trim()}_${post.id}`;
    if (!Array.isArray(this.settings.downloadedPostIds)) {
      this.settings.downloadedPostIds = [];
    }

    if (this.settings.downloadedPostIds.includes(postUniqueKey)) {
      console.log(
        "[Telegram Sync] Пост уже есть в истории загрузок:",
        postUniqueKey,
      );
      return false;
    }

    const date = new Date(post.date);
    const filename = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}_${post.id}.md`;
    const filepath = `${outputFolder}/${filename}`;

    if (this.app.vault.getAbstractFileByPath(filepath)) {
      console.log("[Telegram Sync] Файл уже существует:", filepath);
      this.settings.downloadedPostIds.push(postUniqueKey);
      await this.saveSettings();
      return false;
    }

    const title =
      (post.text || post.formatted)
        .split("\n")[0]
        .replace(/[*_`~#]/g, "")
        .substring(0, 100) || `Пост ${post.id}`;

    // Скачиваем медиа локально и готовим для передачи в n8n
    const localMedia: string[] = [];
    const enrichedMedia: MediaItem[] = [];
    if (post.media && post.media.length > 0) {
      const basePath = (this.app.vault.adapter as any).basePath;
      const attachDir = path.join(outputFolder, "attachments", String(post.id));
      const attachAbs = path.join(basePath, attachDir);
      if (!fs.existsSync(attachAbs)) {
        fs.mkdirSync(attachAbs, { recursive: true });
      }
      let idx = 0;
      for (const m of post.media) {
        idx++;
        const rawExt =
          m.type === "document" && m.name
            ? path.extname(m.name).replace(".", "")
            : this.guessExtension(m.url, m.type);
        const ext = rawExt || "bin";
        const originalName = m.name
          ? m.name.replace(/[<>:"/\\|?*]/g, "_")
          : `${m.type}_${idx}.${ext}`;
        const localName = `${idx}_${originalName}`;
        const localAbs = path.join(attachAbs, localName);
        const localRel = `${attachDir}/${localName}`;
        if (m.type === "video" && !downloadVideos) {
          localMedia.push(`🎥 [Видео ${idx}](${m.url})`);
          enrichedMedia.push({ ...m, name: originalName });
          continue;
        }
        if (m.type === "photo" && !downloadPhotos) {
          localMedia.push(`📷 [Фото ${idx}](${m.url})`);
          enrichedMedia.push({ ...m, name: originalName });
          continue;
        }
        // Фильтр ссылок t.me/ для документов
        const isTelegramPostLink =
          /^https?:\/\/(t\.me|telegram\.me)\//i.test(m.url) &&
          !m.url.includes("cdn-telegram.org");
        if (m.type === "document" && isTelegramPostLink) {
          localMedia.push(
            `📄 [${originalName} (открыть в Telegram)](${m.url})`,
          );
          enrichedMedia.push({
            ...m,
            name: `${originalName} (Telegram)`,
            externalUrl: m.url,
          });
          continue;
        }
        try {
          let buf: Buffer;
          if (fs.existsSync(localAbs)) {
            buf = fs.readFileSync(localAbs);
          } else {
            console.log(`[Telegram Sync] Скачиваю ${m.type}: ${m.url}`);
            buf = await this.httpGetBuffer(m.url);
            fs.writeFileSync(localAbs, buf);
          }
          if (m.type === "document")
            localMedia.push(`📄 [[${localRel}|${originalName}]]`);
          else localMedia.push(`![[${localRel}]]`);
          // base64 для выгрузки через n8n (до 15 МБ)
          if (buf.length <= 15 * 1024 * 1024) {
            enrichedMedia.push({
              ...m,
              name: originalName,
              localFilePath: localRel,
              base64: buf.toString("base64"),
            });
          } else {
            enrichedMedia.push({
              ...m,
              name: originalName,
              localFilePath: localRel,
            });
          }
        } catch (e: any) {
          console.error("[Telegram Sync] Не удалось скачать медиа:", e.message);
          localMedia.push(`⚠️ ${m.type} (не скачано): [открыть](${m.url})`);
          enrichedMedia.push({ ...m, name: originalName });
        }
      }
    }

    const mediaBlock =
      localMedia.length > 0 ? "\n\n" + localMedia.join("\n\n") + "\n" : "";

    const content = `---
title: "${title}"
status: draft
source: telegram
channel: ${channelUsername}
telegram_id: ${post.id}
date: ${post.date}
views: ${post.views || 0}
media_count: ${post.media ? post.media.length : 0}
tags: []
txid: ""
published_at: ""
created_at: ${new Date().toISOString()}
---

# ${title}

${post.formatted || post.text || "*(пост без текста)*"}
${mediaBlock}
---
**Источник:** ${channelUsername}
**Дата публикации:** ${date.toLocaleString("ru-RU")}
**Просмотры:** ${post.views || "N/A"}
`;

    await this.app.vault.create(filepath, content);
    console.log("[Telegram Sync] Сохранён файл:", filepath);

    // === ОТПРАВКА В n8n ===
    if (this.settings.n8nEnabled && this.settings.n8nWebhookUrl) {
      try {
        const n8nResult = await this.sendToN8n({
          id: post.id,
          date: post.date,
          text: post.text,
          formatted: post.formatted,
          views: post.views,
          media: enrichedMedia,
          localPath: filepath,
        });

        if (n8nResult.success && n8nResult.txid) {
          const updatedContent = content
            .replace("status: draft", "status: published")
            .replace('txid: ""', `txid: "${n8nResult.txid}"`)
            .replace(
              'published_at: ""',
              `published_at: "${new Date().toISOString()}"`,
            );

          const file = this.app.vault.getAbstractFileByPath(filepath);
          if (file) {
            await this.app.vault.modify(file as any, updatedContent);
          }
          console.log("[n8n] Пост опубликован, txid:", n8nResult.txid);
        } else if (!n8nResult.success) {
          console.warn("[n8n] Не удалось опубликовать:", n8nResult.error);
          const errorContent =
            content + `\n\n> ⚠️ Ошибка публикации в n8n: ${n8nResult.error}\n`;
          const file = this.app.vault.getAbstractFileByPath(filepath);
          if (file) {
            await this.app.vault.modify(file as any, errorContent);
          }
        }
      } catch (e: any) {
        console.error("[n8n] Критическая ошибка:", e.message);
      }
    }

    // Запоминаем ID скачанного поста
    this.settings.downloadedPostIds.push(postUniqueKey);
    if (this.settings.downloadedPostIds.length > 2000) {
      this.settings.downloadedPostIds =
        this.settings.downloadedPostIds.slice(-2000);
    }
    await this.saveSettings();

    return true;
  }

  // === КРИПТОГРАФИЯ ===
  aesEncrypt(text: string, key: string): string {
    const crypto = window.require("crypto");
    const iv = Buffer.from([
      19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
    ]);
    const keyBuffer =
      key.length >= 128
        ? Buffer.from(key, "hex")
        : crypto.pbkdf2Sync(key, "helper", 1, 32, "sha512");
    const cipher = crypto.createCipheriv("aes-256-cbc", keyBuffer, iv);
    let encrypted = cipher.update(text, "utf8", "hex");
    encrypted += cipher.final("hex");
    return encrypted;
  }

  aesDecrypt(encrypted: string, key: string): string {
    const crypto = window.require("crypto");
    const iv = Buffer.from([
      19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
    ]);
    const keyBuffer =
      key.length >= 128
        ? Buffer.from(key, "hex")
        : crypto.pbkdf2Sync(key, "helper", 1, 32, "sha512");
    const decipher = crypto.createDecipheriv("aes-256-cbc", keyBuffer, iv);
    let decrypted = decipher.update(encrypted, "hex", "utf8");
    decrypted += decipher.final("utf8");
    return decrypted;
  }

  // === ПУБЛИКАЦИЯ В BASTYON ===
  async publishToBastyon(post: {
    id: number;
    formatted: string;
    media?: MediaItem[];
  }): Promise<{ success: boolean; txid?: string; error?: string }> {
    if (
      !this.settings.bastyonAddress ||
      !this.settings.encryptedWif ||
      !this.settings.encryptionKey
    ) {
      return { success: false, error: "Bastyon ключи не настроены" };
    }

    let decryptedWif: string | null = null;

    try {
      decryptedWif = this.aesDecrypt(
        this.settings.encryptedWif,
        this.settings.encryptionKey,
      );

      const share = {
        c: (post.formatted || "").split("\n")[0].substring(0, 100),
        m: post.formatted || "",
        u: "",
        t: ["telegram", "auto"],
        i: (post.media || [])
          .filter((m) => m.type === "photo")
          .map((m) => m.url),
        s: {
          a: ["cm", "r", "i", "u", "p"],
          v: "p",
          videos: [],
          image: "a",
          f: "0",
          c: "",
        },
        l: "ru",
        txidEdit: "",
        txidRepost: "",
      };

      const https = window.require("https");
      const http = window.require("http");
      const postData = JSON.stringify({
        share,
        encryptionKey: this.settings.encryptionKey,
        encryptedWif: this.settings.encryptedWif,
        address: this.settings.bastyonAddress,
      });

      const response = await new Promise<any>((resolve, reject) => {
        const url = new URL("http://127.0.0.1:3000/publish-post");
        const client = url.protocol === "https:" ? https : http;

        const options = {
          hostname: url.hostname,
          port: url.port || 3000,
          path: url.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(postData),
          },
          timeout: 60000,
        };

        const req = client.request(options, (res: any) => {
          let data = "";
          res.on("data", (chunk: string) => {
            data += chunk;
          });
          res.on("end", () => {
            try {
              resolve({ status: res.statusCode, data: JSON.parse(data) });
            } catch {
              resolve({ status: res.statusCode, data });
            }
          });
        });

        req.on("error", reject);
        req.on("timeout", () => {
          req.destroy();
          reject(new Error("Таймаут"));
        });

        req.write(postData);
        req.end();
      });

      if (response.status === 200 && response.data.success) {
        return { success: true, txid: response.data.txid };
      } else {
        return {
          success: false,
          error: response.data.error || "Неизвестная ошибка",
        };
      }
    } catch (error: any) {
      return { success: false, error: error.message };
    } finally {
      decryptedWif = null;
    }
  }
}

// === 1. МОДАЛЬНОЕ ОКНО (открывается по кнопке плагина) ===
class TelegramSettingsModal extends Modal {
  plugin: TelegramToObsidianPlugin;
  renderer: TelegramSettingsRenderer;

  constructor(app: App, plugin: TelegramToObsidianPlugin) {
    super(app);
    this.plugin = plugin;
    this.renderer = new TelegramSettingsRenderer(app, plugin);
  }

  onOpen() {
    const { contentEl, modalEl } = this;
    modalEl.style.width = "780px";
    modalEl.style.maxWidth = "92vw";
    this.renderer.render(contentEl);
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}

// === 2. СТАНДАРТНАЯ ВКЛАДКА НАСТРОЕК OBSIDIAN ===
class TelegramSettingTab extends PluginSettingTab {
  plugin: TelegramToObsidianPlugin;
  renderer: TelegramSettingsRenderer;

  constructor(app: App, plugin: TelegramToObsidianPlugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.renderer = new TelegramSettingsRenderer(app, plugin);
  }

  display(): void {
    this.renderer.render(this.containerEl);
  }
}

// === 3. ОБЩИЙ РЕНДЕРЕР ИНТЕРФЕЙСА ===
class TelegramSettingsRenderer {
  app: App;
  plugin: TelegramToObsidianPlugin;
  private activeTab: string = "sync";
  private tempWif: string = "";

  constructor(app: App, plugin: TelegramToObsidianPlugin) {
    this.app = app;
    this.plugin = plugin;
  }

  private injectStyles(): void {
    let style = document.getElementById(
      "tg-tabs-style",
    ) as HTMLStyleElement | null;
    if (!style) {
      style = document.createElement("style");
      style.id = "tg-tabs-style";
      document.head.appendChild(style);
    }
    style.textContent = `
      .tg-tabs-bar {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-bottom: 24px;
        padding-bottom: 16px;
        border-bottom: 2px solid var(--background-modifier-border);
      }
      .tg-tab-btn {
        background: var(--background-secondary);
        border: 2px solid var(--background-modifier-border);
        border-radius: 8px;
        padding: 12px 20px;
        font-size: 14px;
        font-weight: 500;
        line-height: 1.4;
        cursor: pointer;
        color: var(--text-normal);
        white-space: nowrap;
        text-align: center;
        min-width: 140px;
        height: 48px;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: all 0.2s ease;
      }
      .tg-tab-btn:hover {
        background: var(--background-modifier-hover);
        border-color: var(--interactive-accent);
        transform: translateY(-1px);
      }
      .tg-tab-btn.tg-tab-active {
        background: var(--interactive-accent);
        color: var(--text-on-accent);
        border-color: var(--interactive-accent);
        font-weight: 600;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
      }
      .tg-tab-content {
        margin-top: 20px;
      }
      .tg-status-ok {
        padding: 12px;
        margin-bottom: 20px;
        border-radius: 6px;
        background: #d4edda;
        color: #155724;
        font-weight: 500;
      }
      .tg-status-off {
        padding: 12px;
        margin-bottom: 20px;
        border-radius: 6px;
        background: #f8d7da;
        color: #721c24;
        font-weight: 500;
      }
    `;
  }

  render(containerEl: HTMLElement): void {
    containerEl.empty();
    this.injectStyles();

    containerEl.createEl("h2", { text: "Настройки Telegram Sync" });

    const tabs = [
      { id: "sync", label: "Настройки Telegram Sync" },
      { id: "media", label: "Локальное сохранение медиа" },
      { id: "bastyon", label: "Bastyon (публикация)" },
      { id: "n8n", label: "Интеграция с n8n" },
      { id: "proxy", label: "Настройка прокси" },
    ];

    const tabBar = containerEl.createDiv({ cls: "tg-tabs-bar" });
    const tabContent = containerEl.createDiv({ cls: "tg-tab-content" });

    const renderButtons = () => {
      tabBar.querySelectorAll("button").forEach((btn: any) => {
        btn.toggleClass("tg-tab-active", btn.dataset.tab === this.activeTab);
      });
    };

    const renderContent = () => {
      tabContent.empty();
      switch (this.activeTab) {
        case "sync":
          this.renderSyncTab(tabContent, containerEl);
          break;
        case "media":
          this.renderMediaTab(tabContent);
          break;
        case "bastyon":
          this.renderBastyonTab(tabContent, containerEl);
          break;
        case "n8n":
          this.renderN8nTab(tabContent, containerEl);
          break;
        case "proxy":
          this.renderProxyTab(tabContent, containerEl);
          break;
      }
      renderButtons();
    };

    tabs.forEach((tab) => {
      const btn = tabBar.createEl("button", { text: tab.label });
      btn.dataset.tab = tab.id;
      btn.addClass("tg-tab-btn");
      btn.addEventListener("click", () => {
        this.activeTab = tab.id;
        renderContent();
      });
    });

    renderContent();
  }

  // ==================== ВКЛАДКА 1: SYNC ====================
  private renderSyncTab(el: HTMLElement, rootContainer: HTMLElement): void {
    const statusDiv = el.createDiv();
    statusDiv.addClass(
      this.plugin.settings.isRunning ? "tg-status-ok" : "tg-status-off",
    );
    statusDiv.textContent = this.plugin.settings.isRunning
      ? "🟢 Синхронизация активна"
      : "🔴 Синхронизация остановлена";

    new Setting(el)
      .setName("Тип канала")
      .setDesc("Публичный (парсинг t.me/s/) или приватный (Python + Telethon)")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("public", "Публичный")
          .addOption("private", "Приватный")
          .setValue(this.plugin.settings.channelType)
          .onChange(async (value) => {
            this.plugin.settings.channelType = value as "public" | "private";
            await this.plugin.saveSettings();
            this.render(rootContainer);
          }),
      );

    new Setting(el)
      .setName("Username или ID канала")
      .setDesc(
        "Для публичных: @username или ссылка на пост. Для приватных: -100xxxxxxxxxx",
      )
      .addText((text) =>
        text
          .setPlaceholder("@my_channel, -1001234567890 или https://t.me")
          .setValue(this.plugin.settings.channelUsername)
          .onChange(async (value) => {
            let cleaned = value.trim();

            // 1. Ссылка на пост в приватном канале: https://t.me -> -1001234567890
            const privateMatch = cleaned.match(
              /(?:https?:\/\/)?(?:t\.me|telegram\.me)\/c\/(\d+)/i,
            );
            if (privateMatch) {
              cleaned = `-100${privateMatch[1]}`;
            } else {
              // 2. Ссылка на публичный канал или пост: https://t.me/chp_hmao_ugra/64335 -> chp_hmao_ugra
              const publicMatch = cleaned.match(
                /(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?([^\/\?\s]+)/i,
              );
              if (publicMatch) {
                cleaned = publicMatch[1];
              }
            }

            // Убираем символ @ в начале, если он есть
            cleaned = cleaned.replace(/^@/, "");

            // Если текст изменился после очистки — сразу обновляем поле в интерфейсе
            if (cleaned !== value) {
              text.setValue(cleaned);
            }

            this.plugin.settings.channelUsername = cleaned;
            await this.plugin.saveSettings();
          }),
      );

    if (this.plugin.settings.channelType === "private") {
      el.createEl("h3", {
        text: "Python-скрипт для приватных каналов (Telethon)",
      });

      new Setting(el)
        .setName("Путь к Python-скрипту")
        .setDesc("Полный путь к telethon_parser.py")
        .addText((text) =>
          text
            .setPlaceholder(
              "/home/konstanin/.config/obsidian/Мои записи/.obsidian/plugins/telegram-to-obsidian/telethon_parser.py",
            )
            .setValue(this.plugin.settings.pythonScriptPath)
            .onChange(async (value) => {
              this.plugin.settings.pythonScriptPath = value;
              await this.plugin.saveSettings();
            }),
        );

      new Setting(el)
        .setName("API ID")
        .setDesc("Получите на my.telegram.org → API development tools")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("12345678")
            .setValue(this.plugin.settings.apiId)
            .onChange(async (value) => {
              this.plugin.settings.apiId = value;
              await this.plugin.saveSettings();
            });
        });

      new Setting(el)
        .setName("API Hash")
        .setDesc("Получите на my.telegram.org → API development tools")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("abcdef1234567890abcdef1234567890")
            .setValue(this.plugin.settings.apiHash)
            .onChange(async (value) => {
              this.plugin.settings.apiHash = value;
              await this.plugin.saveSettings();
            });
        });

      new Setting(el)
        .setName("Первый запуск: авторизация")
        .setDesc(
          "При первом запуске введите номер телефона и код. Запустите скрипт вручную в терминале.",
        )
        .addButton((button) =>
          button.setButtonText("📋 Скопировать команду").onClick(() => {
            const cmd = `python3 "${this.plugin.settings.pythonScriptPath}" ${this.plugin.settings.apiId} "${this.plugin.settings.apiHash}" ${this.plugin.settings.channelUsername} "${this.plugin.settings.outputFolder}" ${this.plugin.settings.postsLimit}`;
            navigator.clipboard.writeText(cmd);
            new Notice("✅ Команда скопирована");
          }),
        );
    }

    new Setting(el)
      .setName("Количество постов")
      .setDesc("Сколько последних постов загружать за раз")
      .addSlider((slider) =>
        slider
          .setLimits(1, 50, 1)
          .setValue(this.plugin.settings.postsLimit)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.postsLimit = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(el)
      .setName("Папка для сохранения")
      .setDesc("Куда сохранять посты и вложения")
      .addText((text) =>
        text
          .setPlaceholder("01_Inbox")
          .setValue(this.plugin.settings.outputFolder)
          .onChange(async (value) => {
            this.plugin.settings.outputFolder = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(el)
      .setName("Управление синхронизацией")
      .setDesc("Запустить или остановить автоматическую загрузку постов")
      .addButton((button) =>
        button
          .setButtonText(
            this.plugin.settings.isRunning ? "⏹️ Остановить" : "▶️ Запустить",
          )
          .setCta()
          .onClick(async () => {
            await this.plugin.toggleSync();
            this.render(rootContainer);
          }),
      );

    new Setting(el)
      .setName("Ручной запуск")
      .setDesc("Загрузить посты прямо сейчас")
      .addButton((button) =>
        button.setButtonText("🔄 Загрузить сейчас").onClick(() => {
          this.plugin.fetchPosts();
        }),
      );

    let singlePostUrl = "";
    new Setting(el)
      .setName("Скачать конкретный пост по ссылке")
      .setDesc(
        "Вставьте прямую ссылку на пост из публичного канала (например: https://t.me)",
      )
      .addText((text) =>
        text.setPlaceholder("https://t.me").onChange((value) => {
          singlePostUrl = value.trim();
        }),
      )
      .addButton((button) =>
        button
          .setButtonText("📥 Скачать пост")
          .setCta()
          .onClick(async () => {
            await this.plugin.fetchSinglePostByUrl(singlePostUrl);
          }),
      );

    const historyCount = this.plugin.settings.downloadedPostIds?.length || 0;
    new Setting(el)
      .setName("История загруженных постов")
      .setDesc(
        `В памяти плагина сохранено постов: ${historyCount} (защита от дублей при переносе файлов)`,
      )
      .addButton((button) =>
        button
          .setButtonText("🗑️ Очистить историю")
          .setWarning()
          .onClick(async () => {
            this.plugin.settings.downloadedPostIds = [];
            await this.plugin.saveSettings();
            new Notice("✅ История загруженных ID очищена");
            this.render(rootContainer);
          }),
      );
  }

  // ==================== ВКЛАДКА 2: MEDIA ====================
  private renderMediaTab(el: HTMLElement): void {
    new Setting(el)
      .setName("Скачивать фото")
      .setDesc("Сохранять изображения локально в папку attachments")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.downloadPhotos)
          .onChange(async (value) => {
            this.plugin.settings.downloadPhotos = value;
            await this.plugin.saveSettings();
          }),
      );
    new Setting(el)
      .setName("Скачивать видео")
      .setDesc(
        "Внимание: видео занимают много места и медленно качаются на слабом ПК",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.downloadVideos)
          .onChange(async (value) => {
            this.plugin.settings.downloadVideos = value;
            await this.plugin.saveSettings();
          }),
      );
    new Setting(el)
      .setName("Макс. размер файла (МБ)")
      .setDesc("Файлы больше этого размера не скачиваются (защита диска)")
      .addText((text) =>
        text
          .setPlaceholder("50")
          .setValue(String(this.plugin.settings.maxFileSizeMb))
          .onChange(async (value) => {
            const n = parseInt(value);
            if (!isNaN(n) && n > 0) {
              this.plugin.settings.maxFileSizeMb = n;
              await this.plugin.saveSettings();
            }
          }),
      );
  }
  // ==================== ВКЛАДКА 3: BASTYON ====================
  private renderBastyonTab(el: HTMLElement, rootContainer: HTMLElement): void {
    new Setting(el)
      .setName("Ключ шифрования Bastyon")
      .setDesc(
        "Случайная строка (64 hex символа) для шифрования WIF в Signer Bridge. Генерируется один раз: openssl rand -hex 32",
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("64 hex символа, например: a1b2c3d4e5f6...")
          .setValue(this.plugin.settings.encryptionKey)
          .onChange(async (value) => {
            this.plugin.settings.encryptionKey = value.trim();
            await this.plugin.saveSettings();
          });
      });
    this.tempWif = "";
    new Setting(el)
      .setName("WIF приватный ключ")
      .setDesc(
        this.plugin.settings.encryptedWif
          ? "✅ Ключ уже сохранён. Введите новый для замены."
          : "Экспортируйте WIF (начинается с 5, K или L) из Bastyon и нажмите «Сохранить»",
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("5K... или K... или L...").onChange((value) => {
          this.tempWif = value.trim();
        });
      })
      .addButton((button) =>
        button
          .setButtonText("Сохранить ключ")
          .setCta()
          .onClick(async () => {
            if (!this.plugin.settings.encryptionKey) {
              new Notice('⚠️ Сначала укажите "Ключ шифрования" выше');
              return;
            }
            if (
              !this.tempWif ||
              (this.tempWif.length !== 51 && this.tempWif.length !== 52)
            ) {
              new Notice(
                "⚠️ Неверная длина WIF (${this.tempWif.length} симв.). Должно быть 51 или 52 символа.",
              );
              return;
            }
            try {
              const encrypted = this.plugin.aesEncrypt(
                this.tempWif,
                this.plugin.settings.encryptionKey,
              );
              const decrypted = this.plugin.aesDecrypt(
                encrypted,
                this.plugin.settings.encryptionKey,
              );
              if (decrypted !== this.tempWif) {
                new Notice("❌ Ошибка шифрования: расшифровка не совпадает");
                return;
              }
              this.plugin.settings.encryptedWif = encrypted;
              await this.plugin.saveSettings();
              this.tempWif = "";
              new Notice("✅ WIF ключ успешно зашифрован и сохранён");
              this.render(rootContainer);
            } catch (e: any) {
              new Notice("❌ Ошибка: " + e.message);
            }
          }),
      );
    new Setting(el)
      .setName("Адрес Bastyon")
      .setDesc("Ваш адрес в сети Bastyon (начинается с P)")
      .addText((text) =>
        text
          .setPlaceholder("PC5ZyNr9uMG5ytpTvrCXxgp5Pb6JexqkJ7")
          .setValue(this.plugin.settings.bastyonAddress)
          .onChange(async (value) => {
            this.plugin.settings.bastyonAddress = value.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(el)
      .setName("URL RPC ноды Bastyon")
      .setDesc("Публичная нода для отправки транзакций")
      .addText((text) =>
        text
          .setPlaceholder("135.181.196")
          .setValue(this.plugin.settings.bastyonRpcUrl)
          .onChange(async (value) => {
            this.plugin.settings.bastyonRpcUrl = value.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(el)
      .setName("🗑️ Удалить ключи Bastyon")
      .setDesc("Полностью удалить зашифрованный WIF и адрес из настроек")
      .addButton((button) =>
        button
          .setButtonText("Удалить")
          .setWarning()
          .onClick(async () => {
            new Notice("⚠️ Ключи будут удалены без возможности восстановления");
            this.plugin.settings.bastyonAddress = "";
            this.plugin.settings.encryptedWif = "";
            await this.plugin.saveSettings();
            new Notice("✅ Ключи удалены");
            this.render(rootContainer);
          }),
      );
  }
  // ==================== ВКЛАДКА 4: n8n ====================
  private renderN8nTab(el: HTMLElement, rootContainer: HTMLElement): void {
    new Setting(el)
      .setName("Отправлять посты в n8n")
      .setDesc(
        "После сохранения локально плагин отправит пост в n8n для публикации",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.n8nEnabled)
          .onChange(async (value) => {
            this.plugin.settings.n8nEnabled = value;
            await this.plugin.saveSettings();
            this.render(rootContainer);
          }),
      );
    if (this.plugin.settings.n8nEnabled) {
      new Setting(el)
        .setName("URL webhook n8n")
        .setDesc("Локальный: 127.0.0... | Облако: onrender.com...")
        .addText((text) =>
          text
            .setPlaceholder("onrender.com")
            .setValue(this.plugin.settings.n8nWebhookUrl)
            .onChange(async (value) => {
              this.plugin.settings.n8nWebhookUrl = value.trim();
              await this.plugin.saveSettings();
            }),
        );
      new Setting(el)
        .setName("API ключ (опционально)")
        .setDesc("Для защиты webhook от несанкционированных запросов")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("оставьте пустым, если не используете")
            .setValue(this.plugin.settings.n8nApiKey)
            .onChange(async (value) => {
              this.plugin.settings.n8nApiKey = value;
              await this.plugin.saveSettings();
            });
        });
      new Setting(el)
        .setName("Автопубликация")
        .setDesc(
          "Автоматически публиковать посты (true) или только сохранять локально (false)",
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.autoPublish)
            .onChange(async (value) => {
              this.plugin.settings.autoPublish = value;
              await this.plugin.saveSettings();
            }),
        );
      new Setting(el)
        .setName("Повтор при ошибке")
        .setDesc("Повторять отправку, если n8n недоступен")
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.retryOnFail)
            .onChange(async (value) => {
              this.plugin.settings.retryOnFail = value;
              await this.plugin.saveSettings();
              this.render(rootContainer);
            }),
        );
      if (this.plugin.settings.retryOnFail) {
        new Setting(el)
          .setName("Максимум попыток")
          .setDesc("Сколько раз повторять при ошибке")
          .addSlider((slider) =>
            slider
              .setLimits(1, 10, 1)
              .setValue(this.plugin.settings.maxRetries)
              .setDynamicTooltip()
              .onChange(async (value) => {
                this.plugin.settings.maxRetries = value;
                await this.plugin.saveSettings();
              }),
          );
      }
      new Setting(el)
        .setName("Проверить соединение с n8n")
        .setDesc("Отправить тестовый запрос на webhook")
        .addButton((button) =>
          button.setButtonText("🔍 Тест").onClick(async () => {
            if (!this.plugin.settings.n8nWebhookUrl) {
              new Notice("⚠️ Сначала укажите URL webhook n8n");
              return;
            }
            new Notice("🔄 Тестирование n8n...");
            try {
              const https = window.require("https");
              const http = window.require("http");
              const testUrl = this.plugin.settings.n8nWebhookUrl.replace(
                "telegram-post",
                "test-connection",
              );
              const testPayload = {
                body: {
                  post: {
                    id: 0,
                    date: new Date().toISOString(),
                    text: "Тестовый пост",
                    formatted: "Тестовый пост",
                    media: [],
                  },
                  settings: {
                    autoPublish: false,
                    encryptionKey: this.plugin.settings.encryptionKey || "",
                    encryptedWif: this.plugin.settings.encryptedWif || "",
                    bastyonAddress: this.plugin.settings.bastyonAddress || "",
                  },
                },
              };
              const postData = JSON.stringify(testPayload);
              const response = await new Promise<any>((resolve, reject) => {
                const makeRequest = (requestUrl: string, redirectCount = 0) => {
                  if (redirectCount > 5) {
                    reject(new Error("Слишком много редиректов"));
                    return;
                  }
                  const parsedUrl = new URL(requestUrl);
                  const client = parsedUrl.protocol === "https:" ? https : http;
                  const n8nApiKey = this.plugin.settings.n8nApiKey;
                  const options = {
                    hostname: parsedUrl.hostname,
                    port:
                      parsedUrl.port ||
                      (parsedUrl.protocol === "https:" ? 443 : 80),
                    path: parsedUrl.pathname + parsedUrl.search,
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      "Content-Length": Buffer.byteLength(postData),
                      ...(n8nApiKey ? { "X-API-Key": n8nApiKey } : {}),
                    },
                    timeout: 90000,
                  };
                  const req = client.request(options, (res: any) => {
                    if (
                      [301, 302, 307, 308].includes(res.statusCode) &&
                      res.headers.location
                    ) {
                      new Notice(
                        "🔍 Редирект ${res.statusCode} → ${res.headers.location}",
                      );
                      const redirectUrl = new URL(
                        res.headers.location,
                        requestUrl,
                      ).toString();
                      makeRequest(redirectUrl, redirectCount + 1);
                      return;
                    }
                    let data = "";
                    res.on("data", (chunk: string) => {
                      data += chunk;
                    });
                    res.on("end", () => {
                      try {
                        const json = JSON.parse(data);
                        resolve({ status: res.statusCode, data: json });
                      } catch {
                        resolve({ status: res.statusCode, data: data });
                      }
                    });
                  });
                  req.on("error", reject);
                  req.on("timeout", () => {
                    req.destroy();
                    reject(new Error("Таймаут запроса (90 сек)"));
                  });
                  req.write(postData);
                  req.end();
                };
                makeRequest(testUrl);
              });
              console.log("[n8n Test] Ответ:", response);
              if (response.status === 200) {
                new Notice("✅ n8n ответил успешно!");
              } else if (response.status === 404) {
                new Notice("⚠️ Webhook не найден (404). Проверьте URL в n8n.");
              } else if (response.status >= 500) {
                new Notice(`⚠️ Ошибка сервера n8n (HTTP ${response.status})`);
              } else {
                new Notice(`⚠️ n8n вернул HTTP ${response.status}`);
              }
            } catch (e: any) {
              console.error("[n8n Test] Ошибка:", e);
              new Notice(`❌ Ошибка: ${e.message}`);
            }
          }),
        );
    }
    new Setting(el)
      .setName("Интервал синхронизации (минуты)")
      .setDesc("Как часто проверять новые посты")
      .addSlider((slider) =>
        slider
          .setLimits(5, 240, 5)
          .setValue(this.plugin.settings.syncInterval)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.syncInterval = value;
            await this.plugin.saveSettings();
            if (this.plugin.settings.isRunning) {
              this.plugin.startAutoSync();
            }
          }),
      );
    new Setting(el)
      .setName("Показывать диагностику")
      .setDesc("Подробные сообщения при ошибках")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showDiagnostics)
          .onChange(async (value) => {
            this.plugin.settings.showDiagnostics = value;
            await this.plugin.saveSettings();
          }),
      );
  }
  // ==================== ВКЛАДКА 5: PROXY ====================
  private renderProxyTab(el: HTMLElement, rootContainer: HTMLElement): void {
    new Setting(el)
      .setName("Использовать прокси")
      .setDesc("Включить прокси для обхода блокировок (TOR на порту 9050)")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.proxyEnabled)
          .onChange(async (value) => {
            this.plugin.settings.proxyEnabled = value;
            await this.plugin.saveSettings();
            this.render(rootContainer);
          }),
      );
    if (this.plugin.settings.proxyEnabled) {
      new Setting(el)
        .setName("Хост прокси")
        .setDesc("Обычно 127.0.0.1 для локального TOR")
        .addText((text) =>
          text
            .setPlaceholder("127.0.0.1")
            .setValue(this.plugin.settings.proxyHost)
            .onChange(async (value) => {
              this.plugin.settings.proxyHost = value;
              await this.plugin.saveSettings();
            }),
        );
      new Setting(el)
        .setName("Порт прокси")
        .setDesc("TOR по умолчанию 9050")
        .addText((text) =>
          text
            .setPlaceholder("9050")
            .setValue(String(this.plugin.settings.proxyPort))
            .onChange(async (value) => {
              const port = parseInt(value);
              if (!isNaN(port) && port > 0 && port < 65536) {
                this.plugin.settings.proxyPort = port;
                await this.plugin.saveSettings();
              }
            }),
        );
      new Setting(el).setName("Тип прокси").addDropdown((dropdown) =>
        dropdown
          .addOption("socks5", "SOCKS5 (TOR)")
          .addOption("http", "HTTP")
          .setValue(this.plugin.settings.proxyType)
          .onChange(async (value) => {
            this.plugin.settings.proxyType = value as "socks5" | "http";
            await this.plugin.saveSettings();
          }),
      );
      new Setting(el).setName("Проверить прокси").addButton((button) =>
        button.setButtonText("🔍 Тест").onClick(async () => {
          new Notice("🔄 Тестирование прокси...");
          const endpoints = [
            "https://api.ipify.org?format=json",
            "https://ipinfo.io/json",
          ];
          const client = this.plugin.createHttpClient(endpoints[0]);
          const tryEndpoint = (index: number) => {
            if (index >= endpoints.length) {
              new Notice("⚠️ Прокси подключён, но IP не определён");
              return;
            }
            client
              .get(endpoints[index], (res: any) => {
                let d = "";
                res.on("data", (c: any) => {
                  d += c.toString();
                });
                res.on("end", () => {
                  let ip = "";
                  try {
                    const j = JSON.parse(d);
                    ip = j.ip || j.origin;
                  } catch {}
                  if (ip) new Notice(`✅ Прокси работает! IP: ${ip}`);
                  else tryEndpoint(index + 1);
                });
              })
              .on("error", () => tryEndpoint(index + 1));
          };
          tryEndpoint(0);
        }),
      );
    }
  }
}
