import { classifyDestination, MEET_EXACT_HOSTS } from "./classification.mjs";
import { hasConnectionHost, validName } from "./traffic-name-evidence.mjs";

function text(value, fallback = "") {
  if (value === undefined || value === null || value === "") return fallback;
  return String(value);
}

function lower(value) {
  return text(value).trim().toLowerCase().replace(/\.$/, "");
}

function hostname(value) {
  // Strip a single root dot after removing the optional port.
  const host = text(value).trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0];
  const bracketed = host.match(/^\[([0-9a-f:.]+)\](?::\d+)?$/);
  if (bracketed) return bracketed[1];
  return isIpLiteral(host) ? host : host.replace(/:\d+$/, "").replace(/\.$/, "");
}

function hostFor(input) {
  if (typeof input === "string") return hostname(input);
  const row = input || {};
  const dns = hostname(row.dns_qname || row.domain);
  const sni = hostname(row.sni);
  // An IP placeholder can coexist with a usable name on the same flow.
  // Never pick a winner when the two explicit names disagree.
  if (dns && !isIpLiteral(dns)) {
    if (sni && !isIpLiteral(sni) && dns !== sni) return null;
    return dns;
  }
  if (sni && !isIpLiteral(sni)) return sni;
  return hostname(row.destination || row.destination_key || row.destination_label || dns || sni);
}

function hintText(input) {
  if (!input || typeof input !== "object") return "";
  return [
    input.category,
    input.provider,
    input.dns_category,
    input.traffic_lane,
    input.traffic_role,
    input.traffic_purpose,
  ].filter(Boolean).join(" ").toLowerCase();
}

function isIpLiteral(value) {
  const normalized = lower(value);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(normalized)) return true;
  return normalized.includes(":") && /^[0-9a-f:.]+$/i.test(normalized);
}

function rule(family, category, role, confidence, patterns, options = {}) {
  return { family, category, role, confidence, patterns, exactHosts: options.exactHosts || [],
    source: options.source || "app_family_catalog" };
}

const RULES = [
  rule("YouTube", "video_streaming", "client", "high", [
    "youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "youtubei.googleapis.com",
    "youtube.googleapis.com",
    "youtubeembeddedplayer.googleapis.com",
    "youtube-ui.l.google.com",
    "googlevideo.com",
    "ytimg.com",
    "ggpht.com",
  ]),
  rule("Instagram / Meta", "social_media", "client", "high", [
    "instagram.com",
    "instagram.net",
    "cdninstagram.com",
    "graph.instagram.com",
    "ig.me",
    "threads.net",
    "facebook.com",
    "facebook.net",
    "fb.com",
    "fbcdn.net",
    "fbsbx.com",
    "messenger.com",
    "meta.com",
  ]),
  rule("X / Twitter", "social_media", "client", "high", [
    "x.com",
    "twitter.com",
    "twitter.co",
    "t.co",
    "twimg.com",
    "tweetdeck.com",
  ]),
  rule("LinkedIn", "social_professional", "client", "high", [
    "linkedin.com",
    "licdn.com",
  ]),
  rule("Reddit", "social_media", "client", "high", [
    "reddit.com",
    "redd.it",
    "redditmedia.com",
    "redditstatic.com",
  ]),
  rule("Signal", "messenger", "client", "high", [
    "chat.signal.org",
    "storage.signal.org",
    "cdn.signal.org",
    "cdn2.signal.org",
    "cdn3.signal.org",
    "voip.signal.org",
    "signal.art",
    "signal.group",
    "signal.link",
    "signal.me",
    "signal.tube",
  ]),
  rule("Telegram", "messenger", "client", "high", [
    "telegram.org",
    "telegram.com",
    "telegram.me",
    "t.me",
    "telegra.ph",
    "legra.ph",
    "telesco.pe",
    "tg.dev",
    "cdn-telegram.org",
    "telegram-cdn.org",
    "fragment.com",
    "graph.org",
    "contest.com",
    "comments.app",
    "quiz.directory",
    "usercontent.dev",
    "tdesktop.com",
    "stel.com",
    "ton.org",
    "toncenter.com",
    "tx.me",
    "telega.one",
    "telegram.dog",
    "telegram.space",
  ]),
  rule("Yandex", "search_platform", "client", "medium", [
    "yandex.ru",
    "yandex.com",
    "yandex.by",
    "yandex.kz",
    "yandex.uz",
    "yandex.net",
    "yandex.st",
    "yastatic.net",
    "ya.ru",
    "kinopoiskapiunofficial.tech",
    "yandexvideo.net",
    "yandexadexchange.net",
    "yandexcloud.net",
    "yandexcloud.com",
    "browser.yandex.ru",
    "disk.yandex.ru",
    "taxi.yandex.ru",
    "music.yandex.ru",
    "api.music.yandex.net",
    "mc.yandex.ru",
    "metrika.yandex.ru",
  ]),
  rule("VK / Mail.ru", "social_messenger", "client", "medium", [
    "vk.com",
    "vk.ru",
    "vk.me",
    "vkmessenger.app",
    "vkmessenger.com",
    "vkuser.net",
    "vkusercdn.ru",
    "vkuserlive.com",
    "vkuserlive.net",
    "vkuseraudio.com",
    "vkuseraudio.net",
    "vkuseraudio.ru",
    "vkuserphoto.ru",
    "vkuservideo.com",
    "vkuservideo.net",
    "vkuservideo.ru",
    "vkvideo.ru",
    "vkclips.app",
    "vklive.app",
    "vkplay.ru",
    "vkcache.com",
    "userapi.com",
    "userapi.ru",
    "cdn-vk.net",
    "cdn-vk.ru",
    "vk-cdn.me",
    "vk-cdn.net",
    "mail.ru",
    "imgsmail.ru",
    "mradx.net",
    "my.mail.ru",
    "mycdn.me",
    "ok.ru",
    "okcdn.ru",
    "apiok.ru",
    "odkl.ru",
    "odnoklassniki.ru",
    "vmailru.net",
    "myteam.vmailru.net",
  ]),
  rule("Apple / iCloud", "apple_ecosystem", "mixed_client_system", "medium", [
    "apple.com",
    "icloud.com",
    "icloud-content.com",
    "icloud.apple.com",
    "apple-dns.net",
    "apple-cloudkit.com",
    "app-analytics-services.com",
    "cdn-apple.com",
    "aaplimg.com",
    "mzstatic.com",
    "itunes.apple.com",
    "iosapps.itunes.apple.com",
    "apps.apple.com",
    "podcasts.apple.com",
    "push.apple.com",
    "1-courier.push.apple.com",
    "doh.dns.apple.com",
    "apple-relay.apple.com",
    "configuration.apple.com",
    "gs-loc.apple.com",
    "gs-loc-cn.apple.com",
    "gsp-ssl.ls.apple.com",
    "gspe21-ssl.ls.apple.com",
    "ls-apple.com.akadns.net",
    "ls2-apple.com.akadns.net",
    "xp.apple.com",
  ]),
  rule("Service / system", "service_system", "service_system", "medium", [
    "app-measurement.com",
    "firebaseio.com",
    "firebaseinstallations.googleapis.com",
    "firebaselogging-pa.googleapis.com",
    "crashlytics.com",
    "appsflyer.com",
    "appsflyersdk.com",
    "clarity.ms",
    "mediation.goog",
    "connectivitycheck.gstatic.com",
    "clients3.google.com",
  ]),
  rule("Zoom", "collaboration", "client", "high", ["zoom.us", "zoom.com"]),
  rule("Microsoft Teams", "collaboration", "client", "high", [
    "teams.microsoft.com",
    "teams.cloud.microsoft",
  ]),
  rule("Google Meet", "collaboration", "client", "high", ["meet.google.com"], {
    exactHosts: MEET_EXACT_HOSTS,
  }),
  rule("Webex", "collaboration", "client", "high", ["webex.com"]),
  rule("Google", "google_services", "mixed_client_system", "medium", [
    "google.com",
    "googleapis.com",
    "gstatic.com",
    "googleusercontent.com",
    "googleapis.cn",
    "gvt1.com",
    "gvt2.com",
    "gvt3.com",
    "gmail.com",
    "mail.google.com",
    "docs.google.com",
    "drive.google.com",
    "photos.google.com",
  ]),
  rule("WhatsApp", "messenger", "client", "high", [
    "whatsapp.com",
    "whatsapp.net",
    "wa.me",
    "wl.co",
  ]),
  rule("Microsoft", "microsoft_services", "mixed_client_system", "medium", [
    "microsoft.com",
    "windows.com",
    "live.com",
    "office.com",
    "office365.com",
    "msftconnecttest.com",
    "msftncsi.com",
    "sharepoint.com",
    "onedrive.com",
    "xboxlive.com",
    "azureedge.net",
  ]),
  rule("OpenAI / ChatGPT", "ai_assistant", "client", "high", [
    "openai.com",
    "chatgpt.com",
    "oaistatic.com",
    "oaiusercontent.com",
    "searchgpt.com",
    "sora.com",
  ]),
  rule("Anthropic / Claude", "ai_assistant", "client", "high", [
    "anthropic.com",
    "claude.ai",
    "claude.com",
  ]),
  rule("Other AI tools", "ai_assistant", "client", "high", [
    "copilot.microsoft.com",
    "deepl.com",
    "elevenlabs.io",
    "grok.com",
    "manus.im",
    "x.ai",
    "composer.opera-api.com",
  ]),
  rule("Dropbox / cloud", "personal_cloud", "client", "high", [
    "dropbox.com",
    "dropboxapi.com",
    "dropboxstatic.com",
    "db.tt",
  ]),
  rule("Personal cloud / sync", "personal_cloud", "client", "medium", [
    "syncthing.net",
  ]),
  rule("GitHub / dev", "developer_platform", "client", "high", [
    "github.com",
    "githubusercontent.com",
    "raw.githubusercontent.com",
    "objects.githubusercontent.com",
    "codeload.github.com",
    "githubstatus.com",
    "gitlab.com",
    "bitbucket.org",
    "dev.azure.com",
    "visualstudio.com",
    "vscode.dev",
    "vscode-cdn.net",
  ]),
  rule("Developer / SaaS tools", "developer_saas", "client", "medium", [
    "atlassian.com",
    "datacamp.com",
    "hackernoon.com",
    "harvestapp.com",
    "jetbrains.com",
    "redis.io",
    "redislabs.com",
    "semrush.com",
    "splunkcloud.com",
    "tableau.com",
    "tableausoftware.com",
    "tableauusercontent.com",
  ]),
  rule("Slack", "collaboration", "client", "high", [
    "slack.com",
    "slack-edge.com",
    "slack-imgs.com",
  ]),
  rule("Notion", "productivity", "client", "high", [
    "notion.com",
    "notion.so",
    "notion.site",
    "notionusercontent.com",
  ]),
  rule("Productivity / knowledge tools", "productivity", "client", "high", [
    "canva.com",
    "canva.dev",
    "miro.com",
    "mirostatic.com",
    "mirocdn.com",
    "realtimeboard.com",
    "medium.com",
    "quora.com",
    "kahoot.com",
    "kahoot.it",
  ]),
  rule("Education / learning", "education", "client", "medium", [
    "otus.ru",
    "coursera.org",
    "udemy.com",
    "stepik.org",
  ], { exactHosts: ["school.mos.ru", "foxford.ru"] }),
  rule("MAX", "messenger", "client", "medium", [], { exactHosts: ["web.max.ru"] }),
  rule("Discord", "messenger", "client", "high", [
    "discord.com",
    "discord.gg",
    "discord.media",
    "discordapp.com",
    "discordapp.net",
    "cdn.discordapp.com",
  ]),
  rule("TikTok / ByteDance", "short_video_social", "client", "high", [
    "tiktok.com",
    "tiktokv.com",
    "tiktokcdn.com",
    "tiktokcdn-us.com",
    "tiktokcdn-eu.com",
    "byteoversea.com",
    "ibytedtos.com",
    "byteimg.com",
    "muscdn.com",
    "ttwstatic.com",
  ]),
  rule("Shopping / marketplaces", "shopping_consumer", "client", "medium", [
    "ozon.ru",
    "ozonusercontent.com",
    "ozone.ru",
    "wildberries.ru",
    "wb.ru",
    "wbbasket.ru",
    "wbstatic.net",
    "avito.ru",
    "avito.st",
    "market.yandex.ru",
    "taobao.com",
    "tmall.com",
    "alicdn.com",
    "aliexpress.com",
    "eda.yandex.ru",
    "lavka.yandex.ru",
    "iherb.com",
    "ikea.com",
    "dyson.com",
  ]),
  rule("Finance / banking", "finance", "client", "medium", [
    "tbank.ru",
    "tinkoff.ru",
    "tcsbank.ru",
    "sberbank.ru",
    "sber.ru",
    "sberbank.com",
    "vtb.ru",
    "alfabank.ru",
    "raiffeisen.ru",
    "gazprombank.ru",
    "moex.com",
    "finam.ru",
    "tradingview.com",
    "tradingview-widget.com",
  ]),
  rule("Travel / maps", "travel_maps", "client", "medium", [
    "2gis.ru",
    "2gis.com",
    "dublgis.com",
    "maps.googleapis.com",
    "maps.apple.com",
    "booking.com",
    "airbnb.com",
    "aviasales.ru",
    "tutu.ru",
    "rzd.ru",
  ]),
  rule("Media / streaming", "media_streaming", "client", "medium", [
    "netflix.com",
    "nflximg.com",
    "nflximg.net",
    "nflxvideo.net",
    "twitch.tv",
    "twitchcdn.net",
    "jtvnw.net",
    "ttvnw.net",
    "vimeo.com",
    "vimeocdn.com",
    "spotify.com",
    "spotifycdn.com",
    "spotifycdn.net",
    "scdn.co",
    "music.apple.com",
    "rutube.ru",
    "rutube.app",
    "premier.one",
    "okko.tv",
    "ivi.ru",
    "wink.ru",
    "more.tv",
    "amediateka.ru",
    "kinopoisk.ru",
    "hdrezka.ag",
    "rezka.ag",
    "kinozal.tv",
    "rutracker.org",
    "rutor.info",
    "rutor.is",
    "seasonvar.ru",
    "flibusta.is",
    "flibusta.net",
    "flibusta.site",
  ]),
  rule("Dzen", "news_media", "client", "medium", ["dzen.ru"], {
    exactHosts: ["static.dzeninfra.ru", "avatars.dzeninfra.ru"],
  }),
  rule("Sports.ru", "news_media", "client", "medium", ["sports.ru"]),
  rule("Smart-Lab", "finance", "client", "medium", ["smart-lab.ru"]),
  rule("Habr", "developer_platform", "client", "medium", ["habr.com"]),
  rule("News / public media", "news_media", "client", "high", [
    "euronews.com",
    "meduza.io",
    "thebell.io",
    "proekt.media",
    "holod.media",
    "novayagazeta.ru",
    "novayagazeta.eu",
    "novaya.no",
    "rbc.ru",
    "kommersant.ru",
    "vedomosti.ru",
    "fontanka.ru",
    "lenta.ru",
    "ria.ru",
  ]),
  rule("Games", "game", "client", "high", [
    "konami.com",
    "konami.net",
    "my.konami.net.edgekey.net",
    "my1.konami.net.edgekey.net",
    "supercell.com",
    "clashofclans.com",
    "game-assets.clashofclans.com",
    "game.boombeachgame.com",
    "gameloft.com",
    "steamcommunity.com",
    "steamcontent.com",
    "steampowered.com",
    "steamstatic.com",
    "steamusercontent.com",
    "epicgames.com",
    "roblox.com",
    "rbxcdn.com",
    "minecraft.net",
  ]),
  rule("Diagnostics", "network_diagnostics", "diagnostics", "high", [
    "ipify.org",
    "ifconfig.me",
    "ipinfo.io",
    "browserleaks.com",
    "browserleaks.net",
    "speedtest.net",
    "maxmind.com",
  ]),
  rule("Provider / CDN", "provider_cdn", "provider_fallback", "medium", [
    "azurefd.net",
    "dzeninfra.ru",
    "cloudflare.com",
    "cloudflare.net",
    "cloudfront.net",
    "akamaihd.net",
    "edgesuite.net",
    "edgekey.net",
    "fastly.net",
    "gcorelabs.com",
    "hetzner.com",
    "digitalocean.com",
    "amazonaws.com",
  ]),
];

// Resolve from the full host up through its parents, independent of rule order.
const suffixes = new Map();
const exactHosts = new Map();
for (const entry of RULES) {
  for (const suffix of entry.patterns) suffixes.set(suffix, entry);
  for (const host of entry.exactHosts) exactHosts.set(host, entry);
}

function unknownFamily(host) {
  return {
    app_family: host ? "Other / uncategorized" : "Unknown",
    app_category: host ? "uncategorized" : "unknown",
    traffic_role: "unknown",
    app_confidence: "unknown",
    app_source: isIpLiteral(host) ? "ip_only" : "none",
    matched_pattern: "",
  };
}

function hintedFamily(input, host) {
  // A generic first label is not evidence of the endpoint's owner.
  if (host.startsWith("owa.") || host.startsWith("otel.")) {
    const mail = host.startsWith("owa.");
    return {
      app_family: mail ? "Corporate mail / OWA" : "Service / system",
      app_category: mail ? "productivity_mail" : "service_system",
      traffic_role: mail ? "unknown" : "service_system",
      app_confidence: "low",
      app_source: "category_hint",
      matched_pattern: mail ? "owa." : "otel.",
    };
  }
  const hints = hintText(input);
  if (!hints) return null;
  const make = (family, category, confidence, matched) => ({
    app_family: family,
    app_category: category,
    traffic_role: category === "service_system" ? "service_system"
      : category === "provider_cdn" || hints.includes("cdn") || hints.includes("infra") ? "provider_fallback" : "client",
    app_confidence: confidence,
    app_source: hints.includes("ip_asn") || hints.includes("provider") || hints.includes("network") ? "provider_hint" : "category_hint",
    matched_pattern: matched,
  });
  if (/(facebook|meta|instagram|social_platform)/.test(hints)) return make("Instagram / Meta", "social_media", "medium", "provider:meta");
  if (/(telegram|messaging_platform)/.test(hints)) return make("Telegram", "messenger", "medium", "provider:telegram");
  if (/(youtube|googlevideo|client\.google\.youtube)/.test(hints)) return make("YouTube", "video_streaming", "medium", "category:youtube");
  if (/(apple|icloud|apple_infra|personal_cloud\.icloud)/.test(hints)) return make("Apple / iCloud", "apple_ecosystem", "medium", "provider:apple");
  if (/(google|google_infra)/.test(hints)) return make("Google", "google_services", "medium", "provider:google");
  if (/(microsoft|azure|msn|onedrive)/.test(hints)) return make("Microsoft", "microsoft_services", "medium", "provider:microsoft");
  if (/(openai|chatgpt)/.test(hints)) return make("OpenAI / ChatGPT", "ai_assistant", "medium", "provider:openai");
  if (/(anthropic|claude)/.test(hints)) return make("Anthropic / Claude", "ai_assistant", "medium", "provider:anthropic");
  if (/(dropbox)/.test(hints)) return make("Dropbox / cloud", "personal_cloud", "medium", "provider:dropbox");
  if (/(github|developer_tool|developer_platform)/.test(hints)) return make("GitHub / dev", "developer_platform", "medium", "category:developer");
  if (/(yandex)/.test(hints)) return make("Yandex", "search_platform", "medium", "provider:yandex");
  if (/(vk|mail\.ru)/.test(hints)) return make("VK / Mail.ru", "social_messenger", "medium", "provider:vk");
  if (/(ozon|wildberries|wb\.ru|avito|marketplace|ecommerce|shopping)/.test(hints)) return make("Shopping / marketplaces", "shopping_consumer", "medium", "category:shopping");
  if (/(tinkoff|tbank|sber|vtb|alfabank|bank|finance|tradingview)/.test(hints)) return make("Finance / banking", "finance", "medium", "category:finance");
  if (/(rutube|kinopoisk|ivi|okko|spotify|netflix|twitch|streaming|media)/.test(hints)) return make("Media / streaming", "media_streaming", "medium", "category:media");
  if (/(tiktok|bytedance)/.test(hints)) return make("TikTok / ByteDance", "short_video_social", "medium", "provider:bytedance");
  if (/(whatsapp)/.test(hints)) return make("WhatsApp", "messenger", "medium", "provider:whatsapp");
  if (/(cdn|cloudflare|cloudfront|akamai|fastly|gcore|hetzner|amazon|aws|leaseweb|hosting|vps|shared_infra|cloud_hosting)/.test(hints)) {
    return make("Provider / CDN", "provider_cdn", "low", "provider:cdn-hosting");
  }
  if (/(system|service|analytics|tracker|firebase)/.test(hints)) return make("Service / system", "service_system", "low", "category:service");
  return null;
}

function isPublicGoogleStun(host) {
  return /^stun[0-9]*\.l\.google\.com\.?$/.test(host);
}

// Exclude background endpoints before direct, connection-host and shared
// evidence can be grouped under the same application.
const telemetry = /(^|[.-])(ads?|adv|adblogger|advk|analytics|events|metrics|pixel|sentry|stats|telemetry|tracker|tracking)([.-]|$)/;

function backgroundEndpoint(host, family) {
  if (isPublicGoogleStun(host)) return true;
  if (!["VK / Mail.ru", "Reddit", "Signal", "Dzen", "Sports.ru", "Smart-Lab", "Habr"].includes(family)) return false;
  return knownBackgroundEndpoint(host);
}

function knownBackgroundEndpoint(host) {
  return telemetry.test(host) ||
    /(^|\.)(ms|target)\.vk\.(com|ru)$/.test(host) ||
    /(^|\.)(r0\.mradx\.net|radar\.imgsmail\.ru|1l-hit\.vkplay\.ru)$/.test(host) ||
    /(^|\.)(1l-hit|ad4|an|b2|bs|r|r0|r1|reklama|relap|rs|t|top-fwz1|top-staging|whiteline|xray)\.mail\.ru$/.test(host) ||
    /(^|\.)(alb|pi|w3-reporting)\.reddit\.com$/.test(host);
}

function catalogFamily(host) {
  if (!validName(host)) return null;
  for (let suffix = host; suffix.includes("."); suffix = suffix.slice(suffix.indexOf(".") + 1)) {
    const entry = (host === suffix && exactHosts.get(host)) || suffixes.get(suffix);
    if (!entry) continue;
    if (backgroundEndpoint(host, entry.family)) return unknownFamily(host);
    return {
      app_family: entry.family,
      app_category: entry.category,
      traffic_role: entry.role,
      app_confidence: entry.confidence,
      app_source: entry.source,
      matched_pattern: suffix,
    };
  }
  return null;
}

// The app catalog can identify a vendor even on a background endpoint.
// Destination classification may veto that credit, never grant it.
export function isClientAppMatch(name, app) {
  if (!validName(name) || !isClientFacingAppFamily(app) ||
      !["app_family_catalog", "connection_host", "dns_exact", "dns_linked"].includes(app.app_source)) return false;
  const host = lower(name);
  if (isPublicGoogleStun(host) || sharedStorageApi(host)) return false;
  const destination = classifyDestination(host);
  // A product keyword in a child label must not bypass the exact host rule.
  if (host.endsWith(".edgekey.net") || host.endsWith(".maps.googleapis.com") ||
      host.endsWith(".meetings.googleapis.com")) {
    return destination.reason_code === "dedicated_service_host";
  }
  return !["service_background", "service_system"].includes(destination.traffic_class);
}

// A storage endpoint can serve many callers. The name alone establishes
// neither a specific app nor a system task.
function sharedStorageApi(name) {
  const host = lower(name);
  return /(^|\.)(storage|content-storage-upload)\.googleapis\.com$/.test(host) && validName(host);
}

// Only called for verified names without app credit. No hostnames leave
// the worker. Use identical buckets when reviewing a private historical sample.
export function unmatchedCatalogBucket(host, app, trafficClass) {
  const service = value => value === "service_background" || value === "service_system";
  if (trafficClass === "service_system" || service(app.traffic_role)) return "backgroundBytes";
  if (trafficClass === "service_background") {
    // The v3 reader also uses this coarse class for CDN suffixes. Only an
    // actual provider catalog hit can disambiguate it, never a hint or keyword.
    const name = lower(host);
    const provider = app.traffic_role === "provider_fallback" &&
      ["cloudfront.net", "akamaihd.net", "fastly.net", "cloudflare.com", "cloudflare.net"].includes(app.matched_pattern) &&
      validName(name) && (name === app.matched_pattern || name.endsWith("." + app.matched_pattern));
    if (provider && !knownBackgroundEndpoint(name) &&
        !/(?:^|[^a-z0-9])dns|dns(?:[^a-z0-9]|$)/.test(name) &&
        !/resolver|ocsp|crash|analytics|app-measurement|connectivity|gvt|gstatic|ntp|telemetry|push\.apple|itunes|mzstatic/.test(name)) {
      return "providerBytes";
    }
    return "backgroundBytes";
  }
  if (app.traffic_role === "provider_fallback" || sharedStorageApi(host)) return "providerBytes";
  if (app.app_source !== "none" || isPublicGoogleStun(host) || knownBackgroundEndpoint(host) ||
      service(classifyDestination(host).traffic_class)) return "backgroundBytes";
  return "gapBytes";
}

// traffic-facts only supplies the complete set of same-client DNS answers.
// A family match never selects one of the competing names as the destination.
function sharedFamily(row) {
  if (!row.client_ip || row.destination_kind !== "ip" || !isIpLiteral(row.destination_ip) ||
      row.dns_qname || row.sni || row.connection_host) return null;
  return consensusFamily(row.dns_candidate_domains);
}

export function consensusFamily(candidates) {
  if (!Array.isArray(candidates) || candidates.length > 32 || !candidates.every(validName)) return null;
  const domains = new Set(candidates.map(lower));
  if (domains.size < 2) return null;
  let family;
  for (const domain of domains) {
    const app = catalogFamily(domain);
    if (!isClientAppMatch(domain, app) ||
        (family && app.app_family !== family.app_family)) return null;
    family = app;
  }
  return { ...family, app_source: "dns_consensus", app_confidence: "medium", matched_pattern: "" };
}

// Only the name stage selects a source. Shared DNS sets are app-only evidence
// handled by consensusFamily, never part of the named-byte numerator.
export function resolveApplication(row, source) {
  if (source !== "dns" && source !== "host") return { app: unknownFamily(""), matched: false };
  const { dns_qname, sni, connection_host, traffic_class } = row;
  const name = source === "dns" ? dns_qname : connection_host;
  const app = classifyAppFamily(source === "dns" ? { dns_qname, sni, connection_host } : row);
  const matched = traffic_class !== "service_system" && traffic_class !== "service_background" &&
    isClientAppMatch(name, app);
  return { app, matched };
}

export function classifyAppFamily(input) {
  if (input && typeof input === 'object' && (input.attribution_source === 'aggregate_residual' || input.app_source === 'aggregate_residual')) {
    return { app_family: 'Other / uncategorized', app_category: 'uncategorized', traffic_role: 'unknown',
      app_confidence: 'residual', app_source: 'aggregate_residual', matched_pattern: '' };
  }
  if (input?.dns_status === "shared") return sharedFamily(input) || unknownFamily(input.destination_ip);
  if (input?.connection_host && !input.dns_qname) {
    if (!hasConnectionHost(input)) return unknownFamily("");
    const app = catalogFamily(lower(input.connection_host));
    return app ? { ...app, app_source: "connection_host", app_confidence: "medium" } : unknownFamily(input.connection_host);
  }
  const host = hostFor(input);
  if (host === null || (input?.connection_host && lower(input.connection_host) !== host)) return unknownFamily("");
  return catalogFamily(host) || hintedFamily(input, host) || unknownFamily(host);
}

export function isClientFacingAppFamily(input) {
  const family = typeof input === "string" ? classifyAppFamily(input) : (input || {});
  const role = lower(family.traffic_role || family.app_role);
  if (role === "client" || role === "mixed_client_system") return true;
  return false;
}

export function appFamilyRules() {
  return RULES.map((entry) => ({ ...entry, patterns: [...entry.patterns], exactHosts: [...entry.exactHosts] }));
}
