// The built site in a real browser: every page at phone and desktop width,
// every link, the price finder, the invite page and the support form.
//
//   KALUM_RATES_OFFLINE=1 npm run build
//   npm install --no-save playwright && npx playwright install chromium
//   npm test
//
// Nothing leaves the machine: the browser reaches only the local copy of the
// site, and the support form's endpoint is answered here.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { after, before, test } from "node:test";

const { chromium } = createRequire(import.meta.url)("playwright");

const DIST = new URL("../dist", import.meta.url).pathname;
const SITE = "https://kalum.app";
const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".webp": "image/webp",
  ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".xml": "application/xml", ".txt": "text/plain",
};

/** What GitHub Pages serves for a path: the file, a folder's index, or nothing. */
function fileFor(path) {
  const file = join(DIST, decodeURIComponent(path));
  if (existsSync(file) && statSync(file).isFile()) return file;
  const index = join(file, "index.html");
  return existsSync(index) ? index : null;
}

const pages = readdirSync(DIST, { recursive: true })
  .filter((f) => f.endsWith("index.html"))
  .map((f) => "/" + f.slice(0, -"index.html".length));
/** Old addresses that only send the visitor on. */
const isRedirect = (html) => /http-equiv="refresh"/i.test(html);
const real = pages.filter((p) => !isRedirect(readFileSync(fileFor(p), "utf8")));

let browser, server, origin;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const file = fileFor(path);
    res.writeHead(file ? 200 : 404, { "content-type": TYPES[extname(file ?? "x.html")] ?? "application/octet-stream" });
    res.end(readFileSync(file ?? join(DIST, "404.html")));
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

/** A visitor. `outside` collects every address asked for beyond the site. */
async function visitor(options = {}, answer) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  const outside = [], errors = [];
  await context.route((url) => url.origin !== origin, (route) => {
    outside.push({ url: route.request().url(), body: route.request().postData() });
    return answer ? answer(route) : route.abort();
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("response", (r) => r.status() >= 400 && r.url().startsWith(origin) && errors.push(`${r.status()} ${r.url()}`));
  return { context, page, outside, errors, go: (path) => page.goto(origin + path, { waitUntil: "load" }) };
}
const phone = { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true };

function none(wrong) {
  assert.equal(wrong.length, 0, `${wrong.length}:\n${wrong.join("\n")}`);
}

test("every page opens cleanly on a phone and on a computer", { timeout: 300_000 }, async () => {
  assert.ok(real.length > 50, `${real.length} pages`);
  const wrong = [];
  for (const [device, options] of [["phone", phone], ["computer", {}]]) {
    const v = await visitor(options);
    for (const path of real) {
      v.errors.length = v.outside.length = 0;
      await v.go(path);
      const seen = await v.page.evaluate(() => {
        const root = document.documentElement;
        return {
          lang: root.lang,
          dir: getComputedStyle(root).direction,
          tooWide: root.scrollWidth - root.clientWidth,
          h1: document.querySelectorAll("h1").length,
          title: document.title,
          description: document.querySelector('meta[name="description"]')?.content ?? "",
          twice: [...document.querySelectorAll("[id]")].map((e) => e.id).filter((id, i, all) => all.indexOf(id) !== i),
          nameless: [...document.querySelectorAll("a, button")]
            .filter((e) => !e.textContent.trim() && !e.getAttribute("aria-label") && !e.querySelector("img[alt]:not([alt=''])"))
            .map((e) => e.outerHTML.slice(0, 80)),
          noAlt: [...document.images].filter((i) => !i.hasAttribute("alt")).length,
        };
      });
      const no = (why) => wrong.push(`${device} ${path}: ${why}`);
      const folder = path.split("/")[1];
      const lang = /^[a-z]{2}$/.test(folder) ? folder : "en";
      if (!seen.lang.toLowerCase().startsWith(lang === "tl" ? "" : lang)) no(`lang is ${seen.lang}`);
      if (seen.dir !== (["ar", "ur"].includes(lang) ? "rtl" : "ltr")) no(`reads ${seen.dir}`);
      if (seen.tooWide > 0) no(`${seen.tooWide}px wider than the screen`);
      if (seen.h1 !== 1) no(`${seen.h1} main headings`);
      if (!seen.title || !seen.description) no("no title or description");
      if (seen.twice.length) no(`the same id twice: ${seen.twice}`);
      if (seen.nameless.length) no(`nothing to read out for ${seen.nameless}`);
      if (seen.noAlt) no(`${seen.noAlt} pictures without alt`);
      for (const e of v.errors) no(e);
      for (const o of v.outside) {
        const host = new URL(o.url).host;
        // The one page an advertisement leads to counts its store clicks.
        if (path !== "/call-mexico/" || host !== "www.googletagmanager.com") no(`asks ${host}`);
      }
    }
    await v.context.close();
  }
  none(wrong);
});

test("every link leads somewhere, and translations point at each other", async () => {
  const v = await visitor({ javaScriptEnabled: false });
  const wrong = [], ids = {}, links = {}, others = {};
  for (const path of real) {
    await v.go(path);
    const found = await v.page.evaluate(() => ({
      ids: [...document.querySelectorAll("[id]")].map((e) => e.id),
      links: [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")),
      canonical: document.querySelector('link[rel="canonical"]')?.href,
      others: [...document.querySelectorAll('link[rel="alternate"][hreflang]')].map((l) => l.href),
    }));
    [ids[path], links[path], others[path]] = [found.ids, found.links, found.others];
    // The legal texts are copies; the originals live on legal.neuera.app.
    const original = ["/privacy/", "/terms/"].includes(path) ? "https://legal.neuera.app/kalum" : SITE;
    if (found.canonical !== original + path) wrong.push(`${path}: canonical is ${found.canonical}`);
  }
  for (const [path, hrefs] of Object.entries(links)) {
    for (const href of new Set(hrefs)) {
      if (/^(mailto|tel):/.test(href)) continue;
      const url = new URL(href, SITE + path);
      if (url.protocol !== "https:") wrong.push(`${path}: ${href}`);
      if (url.hostname.replace(/^www\./, "") !== "kalum.app") continue;
      if (!fileFor(url.pathname)) wrong.push(`${path}: no page at ${href}`);
      else if (!extname(url.pathname) && !url.pathname.endsWith("/")) wrong.push(`${path}: ${href} lacks its last /`);
      else if (url.hash && !ids[url.pathname]?.includes(url.hash.slice(1))) wrong.push(`${path}: nothing at ${href}`);
    }
  }
  for (const [path, translations] of Object.entries(others)) {
    for (const t of translations) {
      const there = new URL(t).pathname;
      if (!others[there]) wrong.push(`${path}: translation ${t} is no page`);
      else if (!others[there].includes(SITE + path)) wrong.push(`${path}: ${there} does not point back`);
    }
  }
  for (const [, loc] of readFileSync(join(DIST, "sitemap.xml"), "utf8").matchAll(/<loc>([^<]+)</g)) {
    if (!real.includes(new URL(loc).pathname)) wrong.push(`the sitemap lists ${loc}`);
  }
  await v.context.close();
  none(wrong);
});

const finderPages = () => real.filter((p) => readFileSync(fileFor(p), "utf8").includes("data-finder-data"));

test("the price finder shows each country's own price", async () => {
  assert.ok(finderPages().length >= 2, `${finderPages()}`);
  const wrong = [];
  for (const path of finderPages()) {
    const v = await visitor(phone);
    await v.go(path);
    const box = v.page.locator("[data-finder-input]").first();
    const readout = v.page.locator("[data-finder-readout]").first();
    const rows = JSON.parse(await v.page.locator("[data-finder-data]").first().textContent());
    assert.ok(rows.length > 200);
    for (const [code, name, price] of rows) {
      await box.fill(name);
      const option = v.page.locator("[data-finder-results] [role=option]", { hasText: `+${code}` })
        .filter({ hasText: name }).first();
      if (!(await option.count())) {
        wrong.push(`${path}: "${name}" finds nothing`);
        continue;
      }
      await option.click();
      const shown = await readout.innerText();
      const money = price >= 100 ? `$${(price / 100).toFixed(2)}` : `${price}¢`;
      if (!shown.includes(money) || !shown.includes(name)) wrong.push(`${path}: ${name} is ${money}, shown "${shown}"`);
    }
    if (v.outside.length) wrong.push(`${path}: asks ${v.outside[0].url}`);
    await v.context.close();
  }
  none(wrong);
});

test("the price finder forgives how people type", async () => {
  const v = await visitor();
  const box = v.page.locator("[data-finder-input]").first();
  const readout = v.page.locator("[data-finder-readout]").first();
  await v.go("/");
  for (const typed of ["mexico", "  MEXICO ", "+52", "52", "0052"]) {
    await v.page.locator("[data-finder-chip='91']").first().click();
    await box.fill(typed);
    await box.press("Enter");
    assert.match(await readout.innerText(), /Mexico/, `typed "${typed}"`);
  }
  await box.fill("<img src=x onerror=alert(1)>");
  assert.equal(await v.page.locator("[data-finder-results] img").count(), 0);

  await box.fill("ni");
  await v.page.locator("[role=option]", { hasText: "Nigeria" }).click();
  await box.press("Enter");
  assert.match(await readout.innerText(), /Nigeria/, "Enter after choosing keeps the choice");

  await box.fill("in");
  await box.press("ArrowDown");
  await box.press("ArrowDown");
  const marked = await v.page.locator("[role=option][aria-selected=true] span:nth-child(2)").innerText();
  await box.press("Enter");
  assert.ok((await readout.innerText()).includes(marked));

  await v.go("/es/");
  for (const typed of ["méxico", "mexico"]) {
    await v.page.locator("[data-finder-chip='91']").first().click();
    await box.fill(typed);
    await box.press("Enter");
    assert.match(await readout.innerText(), /México/, `typed "${typed}"`);
  }
  await v.context.close();
});

test("the invite page shows the code, in both languages, and tells nobody", async () => {
  for (const [locale, copied, missing] of [
    ["en-US", "Copied", "This link has no invite code"],
    ["es-MX", "Copiado", "Este enlace no tiene código"],
  ]) {
    const v = await visitor({ ...phone, locale, permissions: ["clipboard-read", "clipboard-write"] });
    for (const code of ["ABCD-EFGH", "abcdefgh", "ABCD%20EFGH", " ABCD-EFGH%20"]) {
      await v.go(`/join/?code=${code}`);
      assert.equal((await v.page.locator("#code").innerText()).trim(), "ABCD-EFGH", code);
    }
    await v.page.locator("#copy").click();
    await v.page.getByText(copied, { exact: true }).waitFor();
    assert.equal(await v.page.evaluate(() => navigator.clipboard.readText()), "ABCD-EFGH");
    for (const query of ["", "?code=", "?code=ABC", "?code=<b>x</b>"]) {
      await v.go(`/join/${query}`);
      assert.ok(await v.page.getByText(missing).isVisible(), query);
      assert.ok(!(await v.page.locator("#code-box").isVisible()));
    }
    assert.deepEqual(v.outside, []);
    assert.deepEqual(v.errors, []);
    await v.context.close();
  }
});

test("the support form says what is wrong, sends once, and admits a failure", async () => {
  let status = 500;
  const v = await visitor(phone, (route) =>
    route.fulfill({ status, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }, body: "{}" }));
  const problem = v.page.locator("#support-form-error"), send = v.page.locator("#support-form-submit");
  await v.go("/support/");
  const failed = (await problem.textContent()).trim();
  await send.click();
  assert.match(await problem.innerText(), /fill in every field/);
  await v.page.locator("#name").fill("Test Visitor");
  await v.page.locator("[name=message]").fill("Hello & <b>hi</b>");
  await v.page.locator("#email").fill("not an address");
  await send.click();
  assert.match(await problem.innerText(), /email/);
  assert.equal(v.outside.length, 0, "nothing is sent until it is right");

  await v.page.locator("#email").fill("visitor@example.com");
  await send.click();
  await problem.waitFor();
  assert.equal((await problem.innerText()).replace(/\s+/g, " "), failed.replace(/\s+/g, " "), "a failed send is not blamed on the visitor");
  assert.equal(await v.page.locator("[name=message]").inputValue(), "Hello & <b>hi</b>", "the message is kept");

  status = 200;
  v.outside.length = 0;
  await send.dblclick();
  await v.page.locator("#support-form-success").waitFor();
  const sent = v.outside.filter((o) => o.body);
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(sent[0].body).message, "Hello & <b>hi</b>");
  await v.context.close();
});

test("the phone menu opens, and a theme choice is remembered", async () => {
  const v = await visitor({ ...phone, colorScheme: "light" });
  await v.go("/");
  const menu = v.page.locator("header details");
  await menu.locator("summary").click();
  assert.ok(await menu.locator("a").first().isVisible());
  const color = () => v.page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const light = await color();
  await v.page.locator('[data-theme-value="dark"]').first().click();
  const dark = await color();
  assert.notEqual(dark, light);
  await v.go("/how-it-works/");
  assert.equal(await color(), dark);
  await v.context.close();
});

test("an address that does not exist gets the 404 page", async () => {
  const v = await visitor(phone);
  const answer = await v.go("/no-such-page/");
  assert.equal(answer.status(), 404);
  assert.ok(await v.page.locator('a[href="/"]').first().isVisible());
  await v.context.close();
});
