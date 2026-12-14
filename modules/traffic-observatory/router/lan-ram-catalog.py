"""Read the bounded pilot catalog from RAM. Never retain observed hostnames."""
import json
import re

_NAME = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]")
_FAMILY = re.compile(r"[A-Za-z0-9][A-Za-z0-9 +./&-]{0,63}")

# Fixed vetoes from app-family.mjs and classification.mjs. These expressions
# can only reject an existing catalog candidate, never grant one by keyword.
_BACKGROUND = re.compile(
    r"app-measurement|firebase|crashlytics|app-analytics-services\.com|"
    r"(?:^|[.-])(?:ads?|doubleclick|adservice|googlesyndication|scorecardresearch|branch|adjust|appsflyer)(?:[.-]|$)")
_SOCIAL = re.compile(
    r"(?:^|[.-])(?:adv|adblogger|advk|analytics|events|metrics|pixel|sentry|stats|telemetry|tracker|tracking)(?:[.-]|$)|"
    r"(?:^|\.)(?:(?:ms|target)\.vk\.(?:com|ru)|r0\.mradx\.net|radar\.imgsmail\.ru|1l-hit\.vkplay\.ru|"
    r"(?:1l-hit|ad4|an|b2|bs|r|r0|r1|reklama|relap|rs|t|top-fwz1|top-staging|whiteline|xray)\.mail\.ru|"
    r"(?:alb|pi|w3-reporting)\.reddit\.com)$")
_CLIENT_FIRST = re.compile(
    r"icloud|dropbox|onedrive|sharepoint|drive\.google|photos\.google|(?:^|\.)calendar\.google\.com$|"
    r"youtube|ytimg\.com|googlevideo\.com|api\.anthropic\.com|chatgpt\.com|openai\.com|(?:^|[.-])zoom\.us$|"
    r"instagram\.com|facebook\.com|fbcdn\.net|(?:^|[.-])dgw(?:-ig)?\.c10r\.|whatsapp\.(?:com|net)|"
    r"(?:^|\.)x\.com$|twitter\.com|github\.com|gmail\.com|mail\.google\.com|imap\.mail\.me\.com")
_SYSTEM = re.compile(
    r"push[.-]apple|configuration\.apple|captive\.apple|ocsp2?\.apple|stocks-data-service\.apple|"
    r"mzstatic|aaplimg|itunes|apple-dns\.net|(?:gs-loc|ls|iphone-ld|cl2|lcdn-locator|pancake|swallow|valid)\.apple\.com|"
    r"cdn-apple\.com|connectivitycheck|dns\.google|clients3\.google|gvt|gstatic|googleapis|msftncsi")
_CDN = re.compile(r"cloudfront|akamai|edgesuite|edgekey|fastly|cloudflare|gcore|g-core")


def _background(host, family):
    if _BACKGROUND.search(host):
        return True
    if family in ("VK / Mail.ru", "Reddit", "Signal") and _SOCIAL.search(host):
        return True
    if _CLIENT_FIRST.search(host):
        return False
    if _SYSTEM.search(host):
        return True
    return not host.endswith((".miro.com", ".2gis.com", ".2gis.ru")) and bool(_CDN.search(host))


class Catalog:
    def __init__(self, path):
        with open(path, "rb") as stream:
            raw = stream.read(65537)
        if len(raw) > 65536:
            raise ValueError("catalog size")
        data = json.loads(raw)
        if (type(data) is not dict or set(data) != {"version", "families", "rules"}
                or type(data["version"]) is not int or data["version"] != 1):
            raise ValueError("catalog schema")
        families, rules = data["families"], data["rules"]
        if (type(families) is not list or not 1 < len(families) <= 128 or families[0] != ""
                or any(type(f) is not str or not _FAMILY.fullmatch(f) for f in families[1:])
                or type(rules) is not list or not 0 < len(rules) <= 1024):
            raise ValueError("catalog limits")
        self.rules = {}
        for rule in rules:
            if type(rule) is not list or len(rule) != 3:
                raise ValueError("catalog row")
            host, exact, child = rule
            if (type(host) is not str or len(host) > 253 or not _NAME.fullmatch(host) or host in self.rules
                    or any(type(i) is not int or not 0 <= i < len(families) for i in (exact, child))):
                raise ValueError("catalog entry")
            self.rules[host] = (families[exact], families[child])

    def family(self, name):
        if not isinstance(name, str) or len(name) > 254 or not name.isascii():
            return ""
        host = (name[:-1] if name.endswith(".") else name).lower()
        if len(host) > 253 or not _NAME.fullmatch(host):
            return ""
        if host in self.rules:
            return self.rules[host][0]
        suffix = host
        while "." in suffix:
            suffix = suffix.split(".", 1)[1]
            rule = self.rules.get(suffix)
            if rule is not None:
                family = rule[1]
                return family if family and not _background(host, family) else ""
        return ""
