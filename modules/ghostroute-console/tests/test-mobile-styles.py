"""The public first paint includes the same shared component styles as Next."""
import gzip
import importlib.util
import io
from pathlib import Path
import re
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('buffer_proxy', ROOT / 'vps/buffer-proxy.py')
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class MobileStylesTest(unittest.TestCase):
    @patch.object(proxy, "ClosingHTTPConnection")
    def test_mobile_response_has_one_length_and_no_upstream_encoding(self, connection):
        body = b'<html><head></head><body><main class="mobile-shell">Top apps</main></body></html>'
        response = connection.return_value.getresponse.return_value
        response.status, response.reason = 200, "OK"
        response.getheaders.return_value = [("Content-Type", "text/html"), ("Content-Length", str(len(body))),
                                            ("Connection", "keep-alive"), ("Transfer-Encoding", "chunked")]
        response.read.return_value = body
        with patch.object(proxy, "DISABLE_NEXT_JS", True):
            for method in ("GET", "HEAD"):
                with self.subTest(method=method):
                    handler = object.__new__(proxy.BufferProxyHandler)
                    handler.path, handler.command = "/m", method
                    handler.request_version, handler.requestline = "HTTP/1.1", method + " /m HTTP/1.1"
                    handler.headers = {"Accept-Encoding": "gzip", "Host": "example.invalid", "Upgrade": "unused"}
                    handler.wfile = io.BytesIO()
                    getattr(handler, "do_" + method)()
                    request = connection.return_value.request.call_args
                    self.assertEqual(request.kwargs["headers"], {"Host": "example.invalid", "Connection": "close"})
                    head, data = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
                    self.assertIn(b"200 OK", head)
                    self.assertNotIn(b"transfer-encoding", head.lower())
                    self.assertEqual(head.lower().count(b"content-length:"), 1)
                    if method == "GET":
                        self.assertIn(b"Content-Encoding: gzip", head)
                        self.assertIn(f"Content-Length: {len(data)}".encode(), head)
                        decoded = gzip.decompress(data)
                        self.assertIn(b"Top apps", decoded)
                        self.assertIn(b"data-ghostroute-mobile-critical", decoded)
                    else:
                        self.assertFalse(data)

    def test_javascript_parts_round_trip_without_splitting_utf8_or_visual_data(self):
        handler = object.__new__(proxy.BufferProxyHandler)
        handler.command = "GET"
        base = "/_next/static/chunks/fixture.js?build=one"
        handler.path = base
        body = ("/*проверка*/" * (proxy.JS_SPLIT_THRESHOLD // 6)).encode()
        headers = {"content-type": "application/javascript"}
        split = lambda: handler._split_js_response(body, headers)
        bootstrap, _ = split()
        self.assertIn(base.encode(), bootstrap)
        chunks = []
        for i in range(1 + (len(body.decode()) - 1) // proxy.JS_SPLIT_PART_SIZE):
            handler.path = f"{base}&{proxy.JS_SPLIT_QUERY_PARAM}={i}"
            chunks.append(split()[0])
        self.assertEqual(b"".join(chunks), body)
        for invalid in ("-1", "broken", str(len(chunks))):
            handler.path = f"{base}&{proxy.JS_SPLIT_QUERY_PARAM}={invalid}"
            self.assertEqual(split()[0], b"")
        for header in ({"content-type": "application/json"}, {**headers, "content-encoding": "br"}):
            self.assertIsNone(handler._split_js_response(body, header))
        self.assertIsNone(handler._split_js_response(body + b"\xff", headers))
        handler.path = "/m/apps"
        self.assertIsNone(split())

    @patch.object(proxy, "DISABLE_NEXT_JS", True)
    def test_mobile_leaders_survive_stream_promotion_once(self):
        handler = object.__new__(proxy.BufferProxyHandler)
        handler.path, handler.command = "/m", "GET"
        head = '<html><head><link rel="stylesheet" href="/_next/static/css/app.css"></head><body>'
        leaders = ('<main class="mobile-shell"><style>.leaders-grid{display:grid}</style>'
                   '<section class="leaders"><div class="leaders-grid"><div>Top apps</div>'
                   '<div>By destination</div><div>Profile connections</div></div></section></main>')
        streamed = (head + '<div hidden id="S:0">' + leaders + '</div>'
                    '<script src="/_next/static/chunks/runtime.js"></script></body></html>').encode()
        headers = {"content-type": "text/html; charset=utf-8"}
        body, actual = handler._dehydrated_html_response(streamed, headers)
        self.assertIn(leaders, body.decode())
        self.assertEqual(body.count(b"Profile connections"), 1)
        self.assertNotIn(b"hidden", body.split(b"<body>")[-1])
        self.assertNotIn(b"/_next/static", body)
        self.assertEqual(actual, headers)
        handler.headers = {}
        self.assertIsNone(handler._selected_encoding(body, actual))
        handler.headers = {"Accept-Encoding": "gzip"}
        self.assertEqual(handler._selected_encoding(body, actual), "gzip")
        for extra in ({"content-type": "application/json"}, {"content-encoding": "gzip"}):
            self.assertIsNone(handler._dehydrated_html_response(streamed, {**headers, **extra}))
        self.assertIsNone(handler._dehydrated_html_response(b"\xff", headers))
        handler.command = "POST"
        self.assertIsNone(handler._dehydrated_html_response(streamed, headers))

    def test_shared_styles_survive_external_stylesheet_removal(self):
        shared = (ROOT / 'app/public/mobile-components.css').read_text()
        self.assertEqual(proxy.MOBILE_CRITICAL_CSS.count(shared), 1)
        self.assertIn('@import "../../public/mobile-components.css"', (ROOT / 'app/src/app/globals.css').read_text())
        handler = object.__new__(proxy.BufferProxyHandler)
        for path in ['/m', '/m/channels', '/m/channels?view=history', '/m/clients']:
            handler.path = path
            html = handler._inline_mobile_css('<html><head><link rel="stylesheet" href="/_next/static/css/app.css"></head><body><main class="mobile-shell"></main></body></html>')
            self.assertIn('data-ghostroute-mobile-critical', html)
            self.assertEqual(html.count(shared), 1)
            self.assertNotIn('rel="stylesheet"', html)
            for selector in ['.detail-row{display:grid', '.channel-filters{display:grid', '.channel-history-row{display:grid', '.channel-health-grid{display:grid']:
                self.assertIn(selector, html)
        handler.path = '/channels'
        self.assertEqual(handler._inline_mobile_css('<head></head>'), '<head></head>')

    def test_mobile_traffic_intelligence_grid_and_details_are_inlined(self):
        handler = object.__new__(proxy.BufferProxyHandler)
        handler.path = '/m/traffic'
        title = 'traffic-intelligence-title'
        html = handler._inline_mobile_css(
            '<head><link rel="stylesheet" href="/_next/static/css/app.css"></head>'
            f'<main class="mobile-shell"><section aria-labelledby="{title}"><h2 id="{title}">Traffic Intelligence</h2>'
            '<dl><div><dt>Verified names</dt><dd>60%</dd></div></dl>'
            '<details><summary>Type breakdown</summary></details></section></main>'
        )
        self.assertNotIn('rel="stylesheet"', html)
        css = re.search(r'<style data-ghostroute-mobile-critical>(.*?)</style>', html, re.DOTALL)
        self.assertIsNotNone(css)
        scope = re.escape(f'.mobile-shell [aria-labelledby="{title}"]')
        self.assertRegex(css.group(1), scope + r'\s*>\s*dl\s*\{[^}]*display:grid')
        self.assertRegex(css.group(1), scope + r'\s+summary\s*\{[^}]*min-height:44px')


if __name__ == '__main__':
    unittest.main()
