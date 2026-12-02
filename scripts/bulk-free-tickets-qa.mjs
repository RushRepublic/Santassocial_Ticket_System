import { readFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";

const origin = process.env.QA_ORIGIN || "http://127.0.0.1:3226";
if (!["localhost", "127.0.0.1"].includes(new URL(origin).hostname))
  throw Error("Use an isolated local demo server.");
if (!process.env.QA_ADMIN_PASSWORD)
  throw Error("Set the isolated QA admin password.");

const browser = await chromium.launch({
  executablePath: process.env.QA_CHROMIUM_PATH,
});
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  const health = await (await page.request.get(origin + "/api/health")).json();
  expect(health).toMatchObject({
    mode: "demo",
    paymentMode: "demo",
    otpMode: "demo",
    whatsappMode: "demo",
    database: "sqlite",
  });
  await page.goto(origin + "/admin/free-tickets");
  await page.getByLabel("Email address").fill("mathu.y@thinkcodesoft.com");
  await page
    .getByLabel("Password", { exact: true })
    .fill(process.env.QA_ADMIN_PASSWORD);
  await page.getByRole("button", { name: /Sign in securely/ }).click();
  const single = page.getByRole("tab", { name: "Single Special Invitation" });
  const bulk = page.getByRole("tab", { name: "Bulk Special Invitations" });
  await expect(single).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("link", { name: "Special Invitations", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Full Name").fill("Unsaved Single Guest");
  await single.focus();
  await single.press("ArrowRight");
  await expect(bulk).toBeFocused();
  await expect(bulk).toHaveAttribute("aria-selected", "true");
  const upload = page.getByLabel("Choose CSV File");
  await expect(upload).toBeEnabled();
  const uploadCard = page.getByRole("region", { name: "Upload Customer CSV" });
  const history = page.getByRole("region", { name: "Import history" });
  const sampleButton = page.getByRole("button", { name: "Download Sample CSV" });
  await expect(upload).toHaveAccessibleDescription(/Up to .* rows/);
  await expect(history.getByText("No imports yet.")).toBeVisible();
  for (const width of [320, 390, 768, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    expect((await single.boundingBox()).width).toBe((await bulk.boundingBox()).width);
    const [heading, card, historyCard, inputBox, sampleBox] = await Promise.all([
      page
        .getByRole("heading", { name: "Special Invitations", exact: true })
        .boundingBox(),
      uploadCard.boundingBox(),
      history.boundingBox(),
      upload.boundingBox(),
      sampleButton.boundingBox(),
    ]);
    expect(card.x).toBe(heading.x);
    expect(historyCard.x).toBe(card.x);
    expect(historyCard.width).toBe(card.width);
    expect(inputBox.height).toBeGreaterThanOrEqual(44);
    if (width <= 390) {
      expect(sampleBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height);
      expect(sampleBox.width).toBe(inputBox.width);
    } else {
      const sampleCenter = sampleBox.y + sampleBox.height / 2;
      const inputCenter = inputBox.y + inputBox.height / 2;
      expect(Math.abs(sampleCenter - inputCenter)).toBeLessThan(2);
    }
  }
  const sampleDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download Sample CSV" }).click();
  expect(await readFile(await (await sampleDownload).path(), "utf8")).toMatch(
    /^\uFEFFName,Mobile Number,Adults,Kids\r\nRahul Kumar/,
  );
  await upload.setInputFiles({
    name: "invalid.xlsx",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not CSV"),
  });
  await expect(
    page
      .getByRole("region", { name: "Upload Customer CSV" })
      .getByRole("alert"),
  ).toContainText("Choose a .csv file");
  await upload.setInputFiles({
    name: "bulk-qa.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      [
        "\uFEFFName,Mobile Number,Adults,Kids",
        '"Sample, One",+91 98765 43210,2,1',
        "Sample Two,9876543211,1,0",
        "Invalid Guest,123,1,0",
      ].join("\r\n"),
    ),
  });
  const preview = page.getByRole("region", { name: "CSV preview rows" });
  await expect(preview.getByRole("columnheader", { name: "Event Date" })).toHaveCount(0);
  await expect(preview.getByRole("row").nth(1)).toContainText("Sample, One");
  await expect(preview.getByRole("row").nth(3)).toContainText(
    "Enter a valid Indian mobile",
  );
  const errorDownload = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Download validation errors" })
    .click();
  expect(await readFile(await (await errorDownload).path(), "utf8")).toContain(
    "Invalid Guest",
  );

  for (const width of [320, 390, 768, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
      `page width at ${width}px`,
    ).toBe(width);
    const box = await preview.boundingBox();
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
  const generate = page.getByRole("button", {
    name: "Generate Bulk Special Invitations",
  });
  await generate.click();
  const confirmation = page.getByRole("dialog");
  const approve = confirmation.getByRole("button", {
    name: "Confirm & Generate",
  });
  await expect(confirmation).toContainText(
    "generate 2 special invitations",
  );
  await expect(confirmation).toHaveAccessibleName("Generate Special Invitations?");
  await expect(approve).toBeDisabled();
  await confirmation.press("Escape");
  await expect(confirmation).toBeHidden();
  await expect(page.getByText("No imports yet.")).toBeVisible();
  await generate.click();
  await confirmation.getByRole("checkbox").check();
  const accepted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/admin/free-tickets/bulk" &&
      response.request().method() === "POST",
  );
  await approve.click();
  expect((await accepted).status()).toBe(202);
  await page.reload();
  await expect(bulk).toHaveAttribute("aria-selected", "true");
  await page
    .getByRole("button", { name: "View results for bulk-qa.csv" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Import results" }),
  ).toBeFocused();
  const results = page.getByRole("region", {
    name: "Ticket generation results",
  });
  await expect(results.getByRole("link", { name: "View ticket" })).toHaveCount(
    2,
    { timeout: 15000 },
  );
  await expect(
    results.getByRole("cell", { name: "Simulated", exact: true }),
  ).toHaveCount(2, { timeout: 20000 });
  await expect(results.getByRole("row").nth(3)).toContainText("Invalid");
  const csvDownload = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download Results CSV" }).click();
  const csv = await readFile(await (await csvDownload).path(), "utf8");
  expect(csv).toContain("WhatsApp Status");
  expect(csv).toContain("Simulated");
  expect(csv).not.toContain("#ss_");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(results).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  const popup = page.waitForEvent("popup");
  await results.getByRole("link", { name: "View ticket" }).first().click();
  const ticket = await popup;
  await expect(
    ticket.getByRole("heading", { name: "Sample, One" }),
  ).toBeVisible();
  await expect(ticket.locator(".ticket-status")).toHaveText("Special Invitation");
  await expect(ticket.locator(".ticket-body > .eyebrow + h2")).toHaveText("Sample, One");
  await expect(ticket.getByRole("heading", { name: /group ticket/i })).toHaveCount(0);
  await expect(ticket.getByText("Event Dates: December 5 & 6, 2026")).toBeVisible();
  await expect(ticket.getByText("Valid for entry on either event day — one day only.")).toBeVisible();
  await ticket.close();
  await single.click();
  await page.getByLabel("Full Name").fill("Single QA Guest");
  await page.getByLabel("Mobile Number").fill("9876543212");
  await page
    .getByRole("button", { name: "Generate Special Invitation", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Single QA Guest" }),
  ).toBeVisible();
  await expect(page.locator(".ticket-status")).toHaveText("Special Invitation");
  await expect(page.locator(".ticket-body > .eyebrow + h2")).toHaveText("Single QA Guest");
  await expect(page.getByRole("heading", { name: /group ticket/i })).toHaveCount(0);
  const bookingId = new URL(page.url()).pathname.split("/").at(-1);
  await page.goto(origin + "/admin/bookings/" + bookingId);
  await expect(page.locator(".status-free")).toHaveText("Special Invitation");
  const details = page.locator(".detail-list");
  await expect(details.getByText("Ticket Type", { exact: true })).toBeVisible();
  await expect(details.getByText("Special Invitation", { exact: true })).toBeVisible();
  console.log(
    "Bulk CSV preview, confirmation, refresh recovery, downloads, responsive layout and the single-ticket flow passed.",
  );
} finally {
  await browser.close();
}
