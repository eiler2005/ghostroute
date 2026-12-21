"""The public first paint includes the same shared component styles as Next."""
import importlib.util
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('buffer_proxy', ROOT / 'vps/buffer-proxy.py')
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class MobileStylesTest(unittest.TestCase):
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
