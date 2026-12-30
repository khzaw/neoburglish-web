import { expect, test } from "bun:test";
import { chromium } from "playwright";

const dist = (name) => Bun.file(`${import.meta.dir}/../dist/${name}`).text();

test("search engines can discover the converter and guide without running the app", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ javaScriptEnabled: false });
    await page.setContent(await dist("index.html"));
    const home = await page.locator('link[rel="canonical"]').getAttribute("href");
    expect(home).toMatch(/^https?:\/\/.+\/$/);
    expect(await page.locator('[property="og:url"]').getAttribute("content")).toBe(home);
    expect(await page.locator('[property="og:image"]').getAttribute("content")).toBe(home + "preview.png");
    const site = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent());
    expect(site).toMatchObject({ "@type": "WebSite", name: "neoburglish", url: home });
    expect(site.mainEntity).toMatchObject({ "@type": "WebApplication", url: home });

    const text = (await page.title()) + " " + (await page.locator("#intro").innerText());
    const description = await page.locator('meta[name="description"]').getAttribute("content");
    for (const term of ["Burglish", "Burmese", "Myanglish", "Myanmar Unicode"]) {
      expect(text).toContain(term);
      expect(description).toContain(term);
    }

    const guide = await page.getByText("Typing guide").getAttribute("href");
    expect(guide).toBe("typing-guide.html");
    await page.setContent(await dist(guide));
    expect(await page.locator('link[rel="canonical"]').getAttribute("href")).toBe(home + guide);
    expect(await page.locator('[property="og:url"]').getAttribute("content")).toBe(home + guide);
    expect(await page.locator("h1").innerText()).toContain("type Burmese");
    expect(await page.locator("table").innerText()).toContain("မင်္ဂလာပါ");
    expect(await page.locator("main .write").getAttribute("href")).toBe("./");

    expect(await dist("robots.txt")).toContain(`Sitemap: ${home}sitemap.xml`);
    const urls = await page.evaluate((xml) => {
      const sitemap = new DOMParser().parseFromString(xml, "application/xml");
      return [...sitemap.querySelectorAll("urlset > url > loc")].map((loc) => loc.textContent);
    }, await dist("sitemap.xml"));
    expect(urls).toEqual([home, home + guide]);
    expect(await dist("sw.js")).not.toMatch(/robots\.txt|sitemap\.xml/);
  } finally {
    await browser.close();
  }
});
