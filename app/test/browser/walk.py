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
    addresses: [sender, family, guardian].map((k) => k.address),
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


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


def fetch(path):
    try:
        response = urllib.request.build_opener(NoRedirect).open(URL + path)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return response.status, response.headers, response.read().decode()


def expect_addresses(page):
    [row] = page.evaluate(READ_KEYS)
    assert len(set(row["addresses"])) == 3, row
    expect(page.locator("code")).to_have_text(row["addresses"])


def check_headers():
    nonces = set()
    for path, expected in (("/", 200), ("/", 200), ("/sender", 200), ("/nowhere", 404)):
        status, headers, page = fetch(path)
        assert status == expected, (path, status)
        [policy] = headers.get_all("Content-Security-Policy")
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
    expect_addresses(page)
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
    for tab in tabs:
        expect_addresses(tab)


def check_squares_key(page):
    page.goto(URL)
    for label in ("Received", "Waiting", "Left"):
        expect(page.locator("main").get_by_text(label, exact=True)).to_be_visible()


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


def check_names(page):
    """The same names on a phone, where the bar has room for one line only."""
    names = ("Rohan Sender", "Meera Family", "Kavita Guardian", "Audit The full record")
    for width in (390, 1280):
        page.set_viewport_size({"width": width, "height": 800})
        page.goto(f"{URL}/sender")
        links = page.get_by_role("navigation", name="Views").get_by_role("link")
        expect(links).to_have_count(len(names))
        for link, name in zip(links.all(), names):
            expect(link).to_have_accessible_name(name)


def check_addresses(page):
    page.set_viewport_size({"width": 320, "height": 640})
    page.goto(f"{URL}/sender")
    summary = page.locator("summary")
    summary.focus()
    page.keyboard.press("Enter")
    expect(page.locator("code").last).to_be_visible()
    bar = page.get_by_role("navigation").bounding_box()
    box = summary.bounding_box()
    assert box["y"] + box["height"] <= bar["y"], "the bar covers what has the focus"
    assert page.evaluate(OVERFLOW) <= 0, "addresses"


OVERFLOW = "document.documentElement.scrollWidth - innerWidth"
CLIPPED = """() => [...document.querySelectorAll('a, button, p, dd, h1, h2')]
  .filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).clipPath === 'none'
    && getComputedStyle(e).display !== 'inline').map((e) => e.textContent)"""
SMALL = """() => [...document.querySelectorAll('main button, main a, main summary, header a, aside a')]
  .filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.textContent)"""


def check_page(page, shots, name):
    width = page.viewport_size["width"]
    expect(page.locator("h1")).to_have_count(1)
    page.wait_for_function("document.fonts.status === 'loaded'")
    page.wait_for_timeout(200)
    assert page.evaluate(OVERFLOW) <= 0, (width, name)
    assert page.evaluate(CLIPPED) == [], (width, name)
    assert page.evaluate(SMALL) == [], (width, name)
    if shots:
        page.screenshot(path=shots / f"{width}-{name}.png")


def check_layout(page, shots):
    for width, height in ((320, 640), (390, 844), (768, 1024), (1440, 900)):
        page.set_viewport_size({"width": width, "height": height})
        for path in (*VIEWS, "/nowhere"):
            page.goto(URL + path)
            check_page(page, shots, path.strip("/") or "welcome")


def check_short_screens(page):
    """A phone held sideways, and 400% zoom on a laptop: the bar is part of the page."""
    for width, height in ((640, 360), (320, 256)):
        page.set_viewport_size({"width": width, "height": height})
        for path in VIEWS:
            page.goto(URL + path)
            check_page(page, None, path)
            expect(page.get_by_role("navigation")).to_have_css("position", "static")


def check_large_text(browser, page):
    """Text at 200%: nothing leaves the page, and the labels in the bar stay apart."""
    without_keys = browser.new_page()
    for path in VIEWS:
        for visitor in (page, without_keys):
            visitor.set_viewport_size({"width": 390, "height": 844})
            visitor.goto(URL + path)
            expect(visitor.locator("main").get_by_text("Opening your demo")).to_have_count(0)
            visitor.wait_for_function("document.fonts.status === 'loaded'")
            visitor.evaluate("document.documentElement.style.fontSize = '200%'")
            assert visitor.evaluate(OVERFLOW) <= 0, path
        expect(page.get_by_role("navigation")).to_be_visible()
        labels = page.get_by_role("navigation").locator("a > span").all()
        boxes = [label.bounding_box() for label in labels]
        # The bar is fixed, so what leaves the screen does not count as overflow of the page.
        assert len(boxes) == 4 and boxes[-1]["x"] + boxes[-1]["width"] <= 390, (path, boxes)
        for left, right in zip(boxes, boxes[1:]):
            assert left["x"] + left["width"] < right["x"], (path, left, right)


def check_layout_without_keys(browser, shots):
    page = browser.new_page(viewport={"width": 320, "height": 640})
    for path in VIEWS:
        page.goto(URL + path)
        expect(page.get_by_role("button", name=START)).to_be_enabled()
        check_page(page, shots, f"no-keys-{path.strip('/') or 'welcome'}")


def breaking(method, error):
    """Makes a browser method fail until the page sets `healed`."""
    return f"""(() => {{
      const original = {method};
      {method} = function (...given) {{
        if (!window.healed) throw new Error('{error}');
        return original.apply(this, given);
      }};
    }})()"""


BREAK_OPEN = breaking("IDBFactory.prototype.open", "blocked")
BREAK_SAVE = breaking("IDBObjectStore.prototype.add", "full")
BREAK_KEYS = "crypto.subtle.generateKey = () => Promise.reject(new Error())"


def broken_page(browser, script, path):
    context = browser.new_context(viewport={"width": 320, "height": 640})
    context.add_init_script(script)
    page = context.new_page()
    page.goto(URL + path)
    return page


def expect_problem(page, shots, problem, name):
    """Said on the page, and read out."""
    for words in problem:
        expect(page.locator("main").get_by_text(words)).to_be_visible()
        expect(page.get_by_role("status")).to_contain_text(words)
    check_page(page, shots, name)


def retry(page):
    page.evaluate("() => { window.healed = true; }")
    page.get_by_role("button", name="Try again").click()


def check_failures(browser, shots):
    unsupported = ("This browser cannot run the demo", "cannot keep the demo’s keys safely")
    open_failed = ("could not be opened", "Nothing was changed")
    create_failed = ("could not start", "use another browser")
    for path, name in (("/", "welcome"), ("/sender", "sender"), ("/about", "about")):
        page = broken_page(browser, BREAK_KEYS, path)
        expect_problem(page, shots, unsupported, f"unsupported-{name}")
        expect(page.locator("main").get_by_role("button")).to_have_count(0)

        page = broken_page(browser, BREAK_OPEN, path)
        expect_problem(page, shots, open_failed, f"open-failed-{name}")
        retry(page)
        expect(page.get_by_role("button", name=START)).to_be_enabled()
        expect(page.locator("main")).to_be_focused()
        expect(page.get_by_role("status")).to_be_empty()

    page = broken_page(browser, BREAK_SAVE, "/sender")
    page.get_by_role("button", name=START).click()
    expect_problem(page, shots, create_failed, "create-failed-sender")
    expect(page.locator("main")).to_be_focused()
    page.get_by_role("link", name="Family allowance").click()
    expect_problem(page, shots, create_failed, "create-failed-welcome")
    retry(page)
    expect(page.locator("main")).to_be_focused()
    expect(page.get_by_role("status")).to_be_empty()
    page.get_by_role("link", name="Continue the demo").click()
    expect(page.get_by_role("heading", name="People")).to_be_visible()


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
            check_squares_key(page)
            check_keyboard(page)
            check_names(page)
            check_addresses(page)
            check_layout(page, shots)
            check_short_screens(page)
            check_large_text(browser, page)
            check_layout_without_keys(browser, shots)
            check_failures(browser, shots)
            browser.close()
        # The one expected error: the unknown page answers 404.
        missing = re.compile(rf"Failed to load resource: .* 404 .*{re.escape(URL)}/nowhere")
        unexpected = [p for p in problems if not missing.fullmatch(p)]
        assert not unexpected, unexpected
        print("walk passed")
    finally:
        # The whole group: `node` may be a launcher with the real one as its child.
        os.killpg(server.pid, signal.SIGTERM)
        server.wait()


if __name__ == "__main__":
    main()
