import { axeOnReady, readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { expect,test,type Route } from "@playwright/test";
import { captureViewport } from "./viewport-capture";
import type { MetaCostUsageSnapshot } from "../../packages/core/src/meta-cost";
import { englishTenantMessages } from "../../lib/i18n/messages/en/tenant";
import { arabicTenantMessages } from "../../lib/i18n/messages/ar/tenant";
import { englishOfficialAdminMessages } from "../../lib/i18n/messages/en/official-admin";
import { arabicOfficialAdminMessages } from "../../lib/i18n/messages/ar/official-admin";
import { formatDateTime, formatNativeDateValue } from "../../lib/i18n/format";
import { registerMetaCostCaptures } from "./meta-cost-captures.fixture";
import { registerSliceFiveTabletJourney } from "./slice-five-tablet.fixture";
import { waitForConnectionsDataServices, waitForTenantView } from "./tenant-view-ready";

const role=process.env.WASALX_E2E_ROLE??"tenant_owner",locale=process.env.WASALX_E2E_LOCALE??"en";
const messages:Readonly<Record<string,string>>=locale==="ar"?arabicTenantMessages:englishTenantMessages;
const t=(key:string)=>messages[key]!;
const admin=locale==="ar"?arabicOfficialAdminMessages:englishOfficialAdminMessages;
const accountA="31000000-0000-4000-8000-000000000001",accountB="31000000-0000-4000-8000-000000000002";
function result(accountId:string,count=1):MetaCostUsageSnapshot{
  const raw=BigInt("12345678901234567890123456")*BigInt(count),rounded=BigInt("1234567890123456789012")*BigInt(count);
  const rawTotal=`${raw/BigInt(1000000)}.${String(raw%BigInt(1000000)).padStart(6,"0")}`,total=`${rounded/BigInt(100)}.${String(rounded%BigInt(100)).padStart(2,"0")}`;
  const rows=Array.from({length:count},(_,index)=>({id:`assessment-${index}`,deliveryId:`delivery-${index}`,accountId,purpose:"UPSTREAM_REFERENCE" as const,
    evidenceMode:"SIMULATED" as const,state:"ESTIMATED" as const,reason:"PROVISIONAL_RATE",delivered:true,reportedFree:false,
    deliveredAt:"2026-10-08T09:00:00.000Z",observedAt:"2026-10-08T09:00:00.000Z",tariffVersionId:"tariff-a",currency:"USD",minorUnits:2,rounding:"LINE" as const,
    unroundedAmount:"12345678901234567890.123456",amount:"12345678901234567890.12",evidenceRedacted:false,inputSha256:"a".repeat(64),receiptSetSha256:"b".repeat(64),admissionSha256:"c".repeat(64),admissionDigestFormat:"pg-jsonb-text-v1" as const,paymentMode:"CUSTOMER" as const,payerState:"UNVERIFIED" as const,timeBasis:"PROVIDER_DELIVERED_TIMESTAMP" as const}));
  return{complete:true,selectedCount:count,selectedSha256:"d".repeat(64),accountId,from:"2026-10-01T00:00:00.000Z",to:"2026-11-01T00:00:00.000Z",rows,
    totals:[{purpose:"UPSTREAM_REFERENCE",evidenceMode:"SIMULATED",currency:"USD",minorUnits:2,rounding:"LINE",tariffVersionId:"tariff-a",periodFrom:"2026-10-01T00:00:00.000Z",periodTo:"2026-11-01T00:00:00.000Z",quantity:count,unroundedAmount:rawTotal,amount:total,partialPeriod:false}],
    coverage:[{purpose:"UPSTREAM_REFERENCE",evidence_mode:"SIMULATED",effects:count,delivered:count,reported_free:0,estimated:count,unresolved:0}]};
}

// Mocked application rendering proves UX only. P08/P10 actual-stack fixtures own
// authority, signed receipt, SQL arithmetic and managed workflow qualification.
test("cost usage preserves exact money, role boundaries, account changes and complete exports",async({page},testInfo)=>{
  let reads=0,failed=false,holdRetired=false,retiredRoute:Route|undefined;
  let notifyRetired:()=>void=()=>{};
  const retiredRequested=new Promise<void>(resolve=>{notifyRetired=resolve;});
  await page.route("**/api/meta-costs/**",async route=>{
    const url=new URL(route.request().url());
    if(url.pathname.endsWith("/accounts"))return route.fulfill({json:[{id:accountA,names:["Customer service"]},{id:accountB,names:["Retired account"]}]});
    if(url.pathname.endsWith("/export")){expect(url.searchParams.get("accountId")).toBe(accountA);return route.fulfill({contentType:"text/csv; charset=utf-8",body:'"amount","currency"\r\n"12345678901234567890.12","USD"\r\n'});}
    if(url.pathname.endsWith("/statements"))return route.fulfill({json:[]});
    reads++;if(failed)return route.fulfill({status:409,json:{error:"PRIVATE_FAILURE_MUST_NOT_RENDER"}});
    const account=url.searchParams.get("accountId");
    if(account==="unattributed")return route.fulfill({json:{...result(accountA,0),accountId:null,totals:[],coverage:[]}});
    if(account===accountB){if(holdRetired){retiredRoute=route;notifyRetired();return;}return route.fulfill({json:{...result(accountB,0),totals:[],coverage:[]}});}
    return route.fulfill({json:result(accountA,101)});
  });
  // Connections loads on demand and vinext links a lazy module's stylesheet only
  // with its chunk (#1429). With every client chunk held, the server HTML and its
  // stylesheets alone must paint the panel styled, and hydration must keep its box.
  let releaseChunks=()=>{},heldChunks=0;
  const chunksReleased=new Promise<void>(resolve=>{releaseChunks=resolve;});
  await page.route("**/_next/static/chunks/**",async route=>{heldChunks++;await chunksReleased;await route.continue();});
  const billing=["tenant_owner","tenant_admin","auditor"].includes(role);
  const panelBox=(node:Element)=>{const panel=node.parentElement!,style=getComputedStyle(panel),rect=panel.getBoundingClientRect();
    return{border:`${style.borderTopStyle} ${style.borderTopWidth}`,radius:style.borderTopLeftRadius,padding:getComputedStyle(node).paddingTop,x:rect.x,width:rect.width,height:rect.height};};
  await page.goto("/app?view=connections",{waitUntil:"commit"});
  let firstPaint:ReturnType<typeof panelBox>|undefined;
  if(billing){
    const painted=page.locator("#main-content details > summary:visible",{hasText:t("cost.title")});
    await expect(painted).toBeVisible();await page.evaluate(()=>document.fonts.ready);await expect.poll(()=>heldChunks).toBeGreaterThan(0);
    firstPaint=await painted.evaluate(panelBox);
    expect(firstPaint.border).toBe("solid 1px");expect(firstPaint.radius).not.toBe("0px");expect(firstPaint.padding).not.toBe("0px");
  }
  releaseChunks();
  const workspace = await waitForTenantView(page, "connections");
  const summary = workspace.locator("summary").filter({ hasText: t("cost.title") });
  if(!billing){await expect(summary).toHaveCount(0);expect(reads).toBe(0);return;}
  expect(await summary.evaluate(panelBox)).toEqual(firstPaint);
  const cost = summary.locator("..");
  const account = cost.getByRole("combobox", { name: t("cost.account"), exact: true });
  await summary.click();await expect(cost.getByText(t("cost.empty"),{exact:true})).toBeVisible();
  await account.selectOption(accountA);
  await expect(cost.getByText("USD 12345678901234567890.12",{exact:true}).first()).toBeVisible();
  await expect(cost.getByText(t("cost.mode.SIMULATED"),{exact:false}).first()).toBeVisible();
  await expect(cost.getByRole("row")).toHaveCount(101);
  await cost.getByRole("button",{name:t("cost.next"),exact:true}).click();await expect(cost.getByRole("row")).toHaveCount(2);
  const download=page.waitForEvent("download");await cost.getByRole("button",{name:t("cost.export"),exact:true}).click();expect((await download).suggestedFilename()).toBe("wasalx-meta-costs.csv");
  await account.selectOption(accountB);await expect(cost.getByText(t("cost.empty"),{exact:true})).toBeVisible();await expect(cost.getByText("USD 12345678901234567890.12",{exact:true})).toHaveCount(0);
  failed=true;await account.selectOption(accountA);await expect(cost.getByRole("alert")).toContainText(t("cost.failed"));await expect(page.getByText("PRIVATE_FAILURE_MUST_NOT_RENDER")).toHaveCount(0);
  failed=false;await cost.getByRole("button",{name:t("cost.retry"),exact:true}).click();await expect(cost.getByRole("table")).toBeVisible();
  // A delayed response from the previous account must not replace the current view.
  holdRetired=true;await account.selectOption(accountB);await retiredRequested;
  await expect(cost.getByRole("table")).toHaveCount(0);
  await expect(cost.getByRole("button",{name:t("cost.export"),exact:true})).toBeDisabled();
  await account.selectOption(accountA);await expect(cost.getByRole("table")).toBeVisible();
  await retiredRoute!.fulfill({json:{...result(accountB,0),totals:[],coverage:[]}});
  await expect(account).toHaveValue(accountA);
  await expect(cost.getByText("USD 12345678901234567890.12",{exact:true}).first()).toBeVisible();
  await waitForConnectionsDataServices(workspace);
  const tableScroll=cost.getByRole("region",{name:t("cost.tableCaption"),exact:true});
  await cost.getByRole("button",{name:t("cost.export"),exact:true}).focus();
  await page.keyboard.press("Tab");await expect(tableScroll).toBeFocused();
  await expect(tableScroll).toHaveCSS("outline-style","solid");await expect(tableScroll).toHaveCSS("outline-width","2px");
  const scroll=await tableScroll.evaluate(element=>({left:element.scrollLeft,max:element.scrollWidth-element.clientWidth,rtl:getComputedStyle(element).direction==="rtl"}));
  // #1453: at 390 px each cost row is a stacked card, so the table never scrolls sideways and the amount sits inside the region.
  if(testInfo.project.name==="mobile-390"){
   expect(scroll.max).toBeLessThanOrEqual(1);
   const region=await readyBoundingBox(tableScroll),amount=await readyBoundingBox(cost.getByText("USD 12345678901234567890.12",{exact:true}).first());
   expect(region,"the cost table region has a box").not.toBeNull();expect(amount,"the row amount has a box").not.toBeNull();
   expect(amount!.x,"the amount starts inside the table region").toBeGreaterThanOrEqual(region!.x-1);
   expect(amount!.x+amount!.width,"the amount ends inside the table region").toBeLessThanOrEqual(region!.x+region!.width+1);
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),"the page scrolls sideways").toBeLessThanOrEqual(1);
  }
  if(scroll.max>1){
   const key=scroll.rtl?(scroll.left>-scroll.max+1?"ArrowLeft":"ArrowRight"):(scroll.left<scroll.max-1?"ArrowRight":"ArrowLeft");
   await page.keyboard.press(key);
   await expect.poll(()=>tableScroll.evaluate(element=>element.scrollLeft)).not.toBe(scroll.left);
   await testInfo.attach(`cost-table-keyboard-${locale}-${testInfo.project.name}`,{body:await captureViewport(page,tableScroll),contentType:"image/png"});
  }
  await expect(cost).toHaveJSProperty("open", true);
  const audit = await axeOnReady(page, "#main-content details[open]");
  expect((await audit.analyze()).violations).toEqual([]);
  await testInfo.attach(`meta-cost-${locale}-${testInfo.project.name}`,{body:await cost.screenshot(),contentType:"image/png"});
});

// Period checks run for both cost roles outside the owner shard budget (#527):
// auditor in the agent/auditor job, tenant_admin in the tenant_admin/supervisor job.
if (role === "auditor" || role === "tenant_admin") {
  test.describe("Meta usage at the UTC month boundary", () => {
    test.use({ timezoneId: "America/Los_Angeles" });

    test("validates the UTC range and reaches usage rows 201 and 202", async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-11-01T00:15:00.000Z"));
      const usage = result(accountA, 202);
      usage.rows[200].amount = "201.01";
      usage.rows[201].amount = "202.02";
      const reads: URLSearchParams[] = [];
      await page.route("**/api/meta-costs/**", (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/accounts")) {
          return route.fulfill({ json: [{ id: accountA, names: ["Usage fixture"] }] });
        }
        if (url.pathname.endsWith("/statements")) return route.fulfill({ json: [] });
        expect(url.pathname).toBe("/api/meta-costs/usage");
        reads.push(url.searchParams);
        return route.fulfill({
          json: url.searchParams.get("accountId") === accountA
            ? usage
            : { ...result(accountA, 0), accountId: null, totals: [], coverage: [] },
        });
      });

      await page.goto("/app?view=connections");
      const workspace = await waitForTenantView(page, "connections");
      expect(await page.evaluate(() => new Date().getDate())).toBe(31);
      // React can retain a hidden stream segment beside the hydrated workspace.
      await page.evaluate((title) => {
        const segment = document.createElement("div");
        segment.hidden = true;
        const details = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = title;
        details.appendChild(summary);
        segment.appendChild(details);
        document.body.appendChild(segment);
      }, t("cost.title"));
      const summary = workspace.locator("summary").filter({ hasText: t("cost.title") });
      await summary.click();
      const cost = summary.locator("..");
      const from = cost.getByLabel(t("cost.from"), { exact: true });
      const to = cost.getByLabel(t("cost.to"), { exact: true });
      // The current UTC month is chosen; exact dates open from the same control.
      const month = cost.getByRole("combobox", { name: admin["officialAdmin.costs.month"], exact: true });
      await expect(month.locator("option:checked")).toHaveText(formatDateTime("2026-11-01T00:00:00Z", locale === "ar" ? "ar" : "en", { month: "long", year: "numeric", timeZone: "UTC" }));
      await expect(from).toBeHidden();
      await month.selectOption("custom");
      await expect(from).toHaveValue("2026-11-01T00:00");
      await expect(to).toHaveValue("2026-12-01T00:00");
      // #1445: each period field repeats its UTC value once in the page locale, unshifted by the
      // browser's zone, as its description and not its name (getByLabel exact above).
      const periodLine = (value: string) => formatNativeDateValue(value, "datetime-local", locale === "ar" ? "ar" : "en");
      expect(periodLine("2026-11-01T00:00")).toMatch(locale === "ar" ? /٢٠٢٦/u : /2026/u);
      await expect(from).toHaveAccessibleDescription(periodLine("2026-11-01T00:00"));
      await expect(to).toHaveAccessibleDescription(periodLine("2026-12-01T00:00"));
      await expect(page.locator(`[id="${await from.getAttribute("aria-describedby")}"]`)).toHaveText(periodLine("2026-11-01T00:00"));
      await expect(cost.getByText(t("cost.empty"), { exact: true })).toBeVisible();

      const before = reads.length;
      await to.fill("2026-10-31T23:59");
      await expect(cost.getByRole("alert").filter({ hasText: t("cost.invalidPeriod") })).toBeVisible();
      await expect(cost.getByRole("button", { name: t("cost.export"), exact: true })).toBeDisabled();
      expect(reads).toHaveLength(before);

      await from.fill("2026-10-31T23:58");
      await expect(cost.getByText(t("cost.empty"), { exact: true })).toBeVisible();
      await to.fill("2026-11-01T00:01");
      await expect(to).toHaveAccessibleDescription(periodLine("2026-11-01T00:01"));
      await cost.getByRole("combobox", { name: t("cost.account"), exact: true }).selectOption(accountA);
      const table = cost.getByRole("table", { name: t("cost.tableCaption"), exact: true });
      await expect(table.getByRole("row")).toHaveCount(101);
      expect(Object.fromEntries(reads.at(-1)!)).toEqual({
        accountId: accountA,
        from: "2026-10-31T23:58:00.000Z",
        to: "2026-11-01T00:01:00.000Z",
      });

      const pager = cost.getByRole("navigation", { name: t("cost.pages"), exact: true });
      const next = pager.getByRole("button", { name: t("cost.next"), exact: true });
      for (const count of [101, 101]) {
        await expect(table.getByRole("row")).toHaveCount(count);
        await expect(table.getByText("USD 201.01", { exact: true })).toHaveCount(0);
        await next.click();
      }
      const rows = table.locator("tbody").getByRole("row");
      await expect(rows).toHaveCount(2);
      await expect(rows).toContainText(["USD 201.01", "USD 202.02"]);
      await expect(next).toBeDisabled();
    });
  });
}

registerSliceFiveTabletJourney(result);
registerMetaCostCaptures(result);
