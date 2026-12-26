"""Walks the built app in Chrome: keys, state, layout and headers.

    pnpm --filter @allowance-vault/app build
    python3 app/test/browser/walk.py [folder for screenshots]

Runs locally, not in CI. Needs Python's Playwright and an installed Chrome.
"""

import os
import pathlib
import re
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request

from playwright.sync_api import expect, sync_playwright

APP = pathlib.Path(__file__).resolve().parents[2]
PORT = 4391
URL = f"http://localhost:{PORT}"
VIEWS = ("/", "/sender", "/family", "/guardian", "/audit", "/about")
START = "Try it with test money"

READ_KEYS = """async () => {
  const open = indexedDB.open('family-allowance');
  const db = await new Promise((ok) => { open.onsuccess = () => ok(open.result); });
  const all = db.transaction('households').objectStore('households').getAll();
  const rows = await new Promise((ok) => { all.onsuccess = () => ok(all.result); });
  db.close();
  return rows.map(({ sender, family, guardian }) => ({
    address: sender.address,
    senderFields: Object.keys(sender).sort(),
    extractable: [sender, family, guardian].map((k) => k.keyPair.privateKey.extractable),
  }));
}"""


def watched(context, problems):
    page = context.new_page()
    page.on("console", lambda m: m.type in ("error", "warning") and problems.append(f"{m.text} {m.location['url']}"))
    page.on("pageerror", lambda e: problems.append(str(e)))
    page.on("request", lambda r: r.url.startswith(URL) or problems.append(f"left origin: {r.url}"))
    return page


def fetch(path):
    try:
        with urllib.request.urlopen(URL + path) as response:
            return response.headers, response.read().decode()
    except urllib.error.HTTPError as error:
        return error.headers, error.read().decode()


def check_headers():
    nonces = set()
    for path in ("/", "/", "/sender", "/nowhere"):
        headers, page = fetch(path)
        policy = headers["Content-Security-Policy"]
        [nonce] = re.findall(r"'nonce-([^']+)'", policy)
        inline = re.findall(r"<script(?![^>]*\bsrc=)([^>]*)>", page)
        assert inline and all(f'nonce="{nonce}"' in script for script in inline), (path, inline)
        assert "unsafe" not in policy, policy
        assert headers["Cache-Control"] == "no-store", path
        nonces.add(nonce)
    assert len(nonces) == 4, nonces


def check_start_and_reload(context, problems):
    page = watched(context, problems)
    page.goto(URL)
    page.get_by_role("button", name=START).click()
    page.wait_for_url("**/sender")
    expect(page.get_by_role("heading", name="People")).to_be_visible()
    [row] = page.evaluate(READ_KEYS)
    assert row["senderFields"] == ["address", "keyPair"], row
    assert row["extractable"] == [False] * 3, row
    page.reload()
    expect(page.locator("code").first).to_have_attribute("title", row["address"])
    return page


def check_two_tabs(context, problems):
    # Slow keys: both tabs have looked for a household before either one saves its own.
    context.add_init_script("""{
      const make = crypto.subtle.generateKey.bind(crypto.subtle);
      crypto.subtle.generateKey = async (...args) => {
        await new Promise((done) => setTimeout(done, 700));
        return make(...args);
      };
    }""")
    tabs = [watched(context, problems) for _ in range(2)]
    for tab in tabs:
        tab.goto(URL)
        expect(tab.get_by_role("button", name=START)).to_be_enabled()
    for tab in tabs:
        tab.get_by_role("button", name=START).click()
    for tab in tabs:
        expect(tab.get_by_role("heading", name="People")).to_be_visible()
    assert len(tabs[0].evaluate(READ_KEYS)) == 1, "two tabs made two households"
    shown = {tab.locator("code").first.get_attribute("title") for tab in tabs}
    assert len(shown) == 1, shown


def check_keyboard(page):
    page.goto(f"{URL}/sender")
    expect(page.get_by_role("heading", name="People")).to_be_visible()
    page.keyboard.press("Tab")
    expect(page.get_by_role("link", name="Skip to content")).to_be_focused()
    guardian = page.get_by_role("navigation").get_by_role("link", name="Kavita")
    for _ in range(8):
        page.keyboard.press("Tab")
        if guardian.evaluate("(link) => link === document.activeElement"):
            break
    page.keyboard.press("Enter")
    page.wait_for_url("**/guardian")
    expect(guardian).to_have_attribute("aria-current", "page")
    expect(page.locator("main")).to_be_focused()


def check_layout(page, shots):
    for width, height in ((320, 640), (390, 844), (768, 1024), (1440, 900)):
        page.set_viewport_size({"width": width, "height": height})
        for path in (*VIEWS, "/nowhere"):
            page.goto(URL + path)
            expect(page.locator("h1")).to_have_count(1)
            page.wait_for_function("document.fonts.status === 'loaded'")
            page.wait_for_timeout(200)
            overflow = "document.documentElement.scrollWidth - innerWidth"
            assert page.evaluate(overflow) <= 0, (width, path)
            clipped = """() => [...document.querySelectorAll('a, button, p, dd, h1, h2')]
              .filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).clipPath === 'none'
                && getComputedStyle(e).display !== 'inline').map((e) => e.textContent)"""
            assert page.evaluate(clipped) == [], (width, path)
            small = """() => [...document.querySelectorAll('main button, main a, nav a')]
              .filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.textContent)"""
            assert page.evaluate(small) == [], (width, path)
            if shots:
                page.screenshot(path=shots / f"{width}{path.replace('/', '-')}.png")


def check_failures(browser):
    broken = {
        "This browser cannot keep": "crypto.subtle.generateKey = () => Promise.reject(new Error())",
        "could not be opened": "IDBFactory.prototype.open = () => { throw new Error('blocked') }",
        "could not start": "IDBObjectStore.prototype.add = () => { throw new Error('full') }",
    }
    for message, script in broken.items():
        context = browser.new_context()
        context.add_init_script(script)
        page = context.new_page()
        page.goto(f"{URL}/sender")
        if message == "could not start":
            page.get_by_role("button", name=START).click()
        expect(page.get_by_text(message)).to_be_visible()
        context.close()


def main():
    shots = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else None
    command = ["node", "node_modules/vite/bin/vite.js", "preview", "--port", str(PORT), "--strictPort"]
    server = subprocess.Popen(command, cwd=APP, stdout=subprocess.DEVNULL, start_new_session=True)
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(URL).close()
                break
            except OSError:
                time.sleep(0.2)
        check_headers()
        problems = []
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel="chrome")
            page = check_start_and_reload(browser.new_context(), problems)
            check_two_tabs(browser.new_context(), problems)
            check_keyboard(page)
            check_layout(page, shots)
            check_failures(browser)
            browser.close()
        # The one expected error: the unknown page answers 404.
        missing = re.compile(rf"Failed to load resource: .* 404 .*{URL}/nowhere")
        unexpected = [p for p in problems if not missing.fullmatch(p)]
        assert not unexpected, unexpected
        print("walk passed")
    finally:
        # The whole group: `node` may be a launcher with the real one as its child.
        os.killpg(server.pid, signal.SIGTERM)
        server.wait()


if __name__ == "__main__":
    main()
