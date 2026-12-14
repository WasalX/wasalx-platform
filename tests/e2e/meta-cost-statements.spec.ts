import { axeOnReady, pressWhenReady } from "../helpers/browser-readiness.mjs";
import {expect,test,type Route,type Download} from '@playwright/test';
import {captureViewport,pauseVisibleRefreshForCaptures} from './viewport-capture';
import {englishTenantMessages} from '../../lib/i18n/messages/en/tenant';
import {arabicTenantMessages} from '../../lib/i18n/messages/ar/tenant';
import { waitForConnectionsDataServices, waitForTenantView } from "./tenant-view-ready";

const role=process.env.WASALX_E2E_ROLE??'tenant_owner',locale=process.env.WASALX_E2E_LOCALE??'en';
const messages:Readonly<Record<string,string>>=locale==='ar'?arabicTenantMessages:englishTenantMessages,t=(key:string)=>messages[key]!;
const accountA='31000000-0000-4000-8000-000000000001',accountB='31000000-0000-4000-8000-000000000002',id='31000000-0000-4000-8000-000000000003';
const statement={id,purpose:'UPSTREAM_CHARGE',basisKind:'UPSTREAM_SOURCE',evidenceMode:'SIMULATED',currency:'USD',periodFrom:'2026-10-01T00:00:00.000Z',periodTo:'2026-11-01T00:00:00.000Z',
 amount:'12345678901234567890.12',quantity:null,coverage:'ACCOUNT_PERIOD_SOURCE_CONFIRMED',publishedAt:'2026-11-02T00:00:00.000Z',predecessorId:'31000000-0000-4000-8000-000000000004',superseded:false,publicationSha256:'a'.repeat(64),sourceAvailability:'RETAINED_RESTRICTED'};
const adjustments=[{statementVersionId:'31000000-0000-4000-8000-000000000005',amount:'-0.123456789012',treatment:'INCLUDED_IN_REPLACEMENT'},
 {statementVersionId:'31000000-0000-4000-8000-000000000006',amount:'0.987654321098',treatment:'EXCLUDED_FROM_REPLACEMENT'}];
const publication={quantity:null,estimatedAmount:'12345678901234567890.111111111111',difference:'0.008888888889',adjustments,upstreamPublications:[]};
const csv='\uFEFF"rowType","id","amount","estimatedAmount","difference","adjustmentAmount","adjustmentTreatment"\r\n'+
 `"STATEMENT","${id}","${statement.amount}","${publication.estimatedAmount}","${publication.difference}","",""\r\n`+
 adjustments.map(x=>`"ADJUSTMENT","${id}","","","","${x.amount}","${x.treatment}"\r\n`).join('');
async function downloadText(download:Download){const stream=await download.createReadStream();expect(stream).not.toBeNull();const chunks:Buffer[]=[];for await(const chunk of stream!)chunks.push(Buffer.from(chunk));return Buffer.concat(chunks).toString('utf8');}

// Mocked data proves the mounted tenant UI and actual downloaded bytes only.
// Real publication, calculation, CSV controller and role enforcement have
// separate API/actual-stack oracles; this is never financial/live authority.
test('published statement history preserves exact amounts, unknown quantity and stale-account fences',async({page},testInfo)=>{
 await page.clock.setFixedTime(new Date('2026-10-15T12:00:00.000Z'));
 await pauseVisibleRefreshForCaptures(page);
 const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
 let statementReads=0,oldRoute:Route|undefined,holdOld=false,initial:Route|undefined,detailRoute:Route|undefined,delayDetail=false;
 const earlierStart='2026-09-01T00:00';
 const earlierPeriod={...statement,id:'31000000-0000-4000-8000-000000000007',periodFrom:`${earlierStart}:00.000Z`,periodTo:statement.periodFrom,amount:'91.23'};
 const periodUsage='45.67';
 let earlierHistory:Route|undefined;
 let usageModule:Route|undefined;
 await page.route(/\/MetaCostUsage-[^/]+\.js$/,route=>{usageModule=route;});
 await page.route('**/api/meta-costs/**',async route=>{
  const url=new URL(route.request().url());
  const accountId=url.searchParams.get('accountId'),from=url.searchParams.get('from'),to=url.searchParams.get('to');
  const changedPeriod=accountId===accountA&&from===earlierPeriod.periodFrom&&to===statement.periodTo;
  if(url.pathname.endsWith('/accounts'))return route.fulfill({json:[{id:accountA,names:['Customer service']},{id:accountB,names:['Other account']}]});
  if(url.pathname.endsWith('/statement-export'))return route.fulfill({contentType:'text/csv; charset=utf-8',body:csv});
  if(url.pathname.endsWith(`/statements/${id}`)){if(delayDetail){detailRoute=route;return;}return route.fulfill({json:{id,statement:publication}});}
  if(url.pathname.endsWith('/statements')){
   statementReads++;if(url.searchParams.get('accountId')===accountB){if(holdOld){oldRoute=route;return;}return route.fulfill({json:[]});}
   if(changedPeriod){earlierHistory=route;return;}
   if(!initial&&statementReads===1){initial=route;return;}return route.fulfill({json:[statement]});
  }
  const totals=changedPeriod?[{purpose:'UPSTREAM_REFERENCE',evidenceMode:'SIMULATED',currency:'USD',minorUnits:2,rounding:'LINE',tariffVersionId:'synthetic-tariff',periodFrom:from,periodTo:to,quantity:1,unroundedAmount:periodUsage,amount:periodUsage,partialPeriod:false}]:[];
  return route.fulfill({json:{complete:true,selectedCount:totals.length,selectedSha256:'b'.repeat(64),accountId,from,to,rows:[],totals,coverage:[]}});
 });
 await page.goto('/app?view=connections');
 const workspace = await waitForTenantView(page, "connections");
 const summary = workspace.locator("summary").filter({ hasText: t("cost.title") });
 if(!['tenant_owner','tenant_admin','auditor'].includes(role)){await expect(summary).toHaveCount(0);expect(statementReads).toBe(0);expect(errors).toEqual([]);return;}
 const disclosure = summary.locator("..");
 // Keep the lazy panel pending while the operator uses the disclosure.
 await expect.poll(()=>Boolean(usageModule)).toBe(true);
 await expect(summary).toBeVisible();await summary.focus();await expect(summary).toBeFocused();
 await page.keyboard.press('Enter');await expect(disclosure).toHaveJSProperty('open',true);
 await expect(disclosure.getByRole('status')).toHaveText(t('tenant.loading.section'));
 await usageModule!.continue();
 const accounts=disclosure.getByRole('combobox',{name:t('cost.account'),exact:true});
 await expect(accounts).toBeVisible();await expect(summary).toBeFocused();await accounts.selectOption(accountA);
 const panel=disclosure.getByRole('region',{name:t('cost.statement.title'),exact:true});
 await expect.poll(()=>Boolean(initial)).toBe(true);await expect(panel.getByRole('status')).toContainText(t('cost.loading'));expect(errors).toEqual([]);
 await initial!.fulfill({json:[]});await expect(panel.getByText(t('cost.statement.empty'),{exact:true})).toBeVisible();
 await accounts.selectOption(accountB);await expect(panel.getByText(t('cost.statement.empty'),{exact:true})).toBeVisible();
 await accounts.selectOption(accountA);await expect(panel.getByText('USD '+statement.amount,{exact:true})).toBeVisible();
 await pressWhenReady(panel.getByRole('button',{name:t('cost.statement.details'),exact:true}), 'Enter');
 const detail=panel.getByRole('region',{name:t('cost.statement.details'),exact:true});
 await expect(detail.getByText(t('cost.statement.quantityUnknown'),{exact:false})).toBeVisible();
 await expect(detail.getByText('USD '+publication.estimatedAmount,{exact:true})).toBeVisible();
 await expect(detail.getByText('USD '+publication.difference,{exact:true})).toBeVisible();
 await expect(detail.getByText('USD '+publication.estimatedAmount,{exact:true})).toHaveAttribute('dir','ltr');
 for(const item of adjustments){const row=detail.getByRole('row').filter({hasText:'USD '+item.amount});await expect(row).toContainText(t(`cost.statement.treatment.${item.treatment}`));}
 await expect(detail.getByText(t('cost.statement.source.RETAINED_RESTRICTED'),{exact:true})).toBeVisible();
 for(const raw of [id,statement.predecessorId,...adjustments.map(x=>x.statementVersionId)])await expect(panel.getByText(raw,{exact:false})).toHaveCount(0);
 await waitForConnectionsDataServices(workspace);
 for(const key of ["cost.statement.history","cost.statement.adjustments"]){
  const tableScroll=panel.getByRole("region",{name:t(key),exact:true});
  await tableScroll.focus();await page.keyboard.press("Shift+Tab");await expect(tableScroll).not.toBeFocused();
  await page.keyboard.press("Tab");await expect(tableScroll).toBeFocused();
  await expect(tableScroll).toHaveCSS("outline-style","solid");await expect(tableScroll).toHaveCSS("outline-width","2px");
  const scroll=await tableScroll.evaluate(element=>({left:element.scrollLeft,max:element.scrollWidth-element.clientWidth,rtl:getComputedStyle(element).direction==="rtl"}));
  if(scroll.max>1){
   const key=scroll.rtl?(scroll.left>-scroll.max+1?"ArrowLeft":"ArrowRight"):(scroll.left<scroll.max-1?"ArrowRight":"ArrowLeft");
   await page.keyboard.press(key);
   await expect.poll(()=>tableScroll.evaluate(element=>element.scrollLeft)).not.toBe(scroll.left);
  }
  await testInfo.attach(`statement-table-keyboard-${key}-${locale}-${testInfo.project.name}`,{body:await captureViewport(page,tableScroll),contentType:"image/png"});
 }
 await expect(disclosure).toHaveJSProperty("open", true);
 expect((await (await axeOnReady(page, "#main-content details[open]")).analyze()).violations).toEqual([]);
 const downloaded=page.waitForEvent('download');await panel.getByRole('button',{name:t('cost.statement.export'),exact:true}).click();
 const file=await downloaded;expect(file.suggestedFilename()).toBe('wasalx-cost-statements.csv');expect(await downloadText(file)).toBe(csv);
 await testInfo.attach(`statement-breakdown-${locale}-${testInfo.project.name}`,{body:await captureViewport(page,detail),contentType:'image/png'});
 await pressWhenReady(detail.getByRole('button',{name:t('cost.statement.closeDetails'),exact:true}), 'Enter');await expect(detail).toHaveCount(0);expect(errors).toEqual([]);
 // A late detail cannot restore a closed/superseded account selection.
 delayDetail=true;await panel.getByRole('button',{name:t('cost.statement.details'),exact:true}).click();await expect.poll(()=>Boolean(detailRoute)).toBe(true);
 await detail.getByRole('button',{name:t('cost.statement.closeDetails'),exact:true}).click();
 holdOld=true;await accounts.selectOption(accountB);await expect.poll(()=>Boolean(oldRoute)).toBe(true);
 await expect(panel.getByText('USD '+statement.amount,{exact:true})).toHaveCount(0);await expect(panel.getByRole('button',{name:t('cost.statement.export'),exact:true})).toBeDisabled();
 await detailRoute!.fulfill({json:{id,statement:{...publication,estimatedAmount:'999.000000000001'}}});await expect(panel.getByText('USD 999.000000000001',{exact:true})).toHaveCount(0);
 await accounts.selectOption(accountA);await expect(panel.getByText('USD '+statement.amount,{exact:true})).toBeVisible();
 await oldRoute!.fulfill({json:[]});await expect(panel.getByText('USD '+statement.amount,{exact:true})).toBeVisible();
 delayDetail=false;
 await panel.getByRole('button',{name:t('cost.statement.details'),exact:true}).click();
 await expect(detail.getByText('USD '+publication.estimatedAmount,{exact:true})).toBeVisible();
 await disclosure.getByLabel(t('cost.from'),{exact:true}).fill(earlierStart);
 await expect(disclosure.getByText('USD '+periodUsage,{exact:true})).toBeVisible();
 await expect.poll(()=>Boolean(earlierHistory)).toBe(true);
 await expect(panel.getByRole('status')).toContainText(t('cost.loading'));
 await earlierHistory!.fulfill({json:[earlierPeriod,statement]});
 const periodRow=panel.getByRole('row').filter({hasText:'USD '+earlierPeriod.amount});
 await expect(periodRow).toBeVisible();
 await expect(panel.getByRole('region',{name:t('cost.statement.details'),exact:true})).toHaveCount(0);
 expect(errors).toEqual([]);
 await expect(disclosure).toHaveJSProperty("open", true);
 expect((await (await axeOnReady(page, "#main-content details[open]")).analyze()).violations).toEqual([]);
 await testInfo.attach(`statement-history-${locale}-${testInfo.project.name}`,{body:await captureViewport(page,periodRow,[panel],{ready:[periodRow]}),contentType:'image/png'});
});

// Failure paths run for both cost roles outside the owner shard budget (#527).
if(role==='tenant_admin'||role==='auditor'){
 test('statement history, detail and export failures stay redacted and recover on retry',async({page})=>{
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  const secret='PRIVATE_STATEMENT_FAILURE_MUST_NOT_RENDER';
  let listFails=true,detailFails=true,exportFails=true,listReads=0,detailReads=0,exportReads=0,downloads=0;
  page.on('download',()=>{downloads++;});
  await page.route('**/api/meta-costs/**',route=>{
   const url=new URL(route.request().url());
   if(url.pathname.endsWith('/accounts'))return route.fulfill({json:[{id:accountA,names:['Customer service']}]});
   if(url.pathname.endsWith('/statement-export')){exportReads++;
    return exportFails?route.fulfill({status:409,json:{error:secret}}):route.fulfill({contentType:'text/csv; charset=utf-8',body:csv});}
   if(url.pathname.endsWith(`/statements/${id}`)){detailReads++;
    return detailFails?route.fulfill({status:503,json:{error:secret}}):route.fulfill({json:{id,statement:publication}});}
   if(url.pathname.endsWith('/statements')){listReads++;expect(url.searchParams.get('accountId')).toBe(accountA);
    return listFails?route.fulfill({status:409,json:{error:secret}}):route.fulfill({json:[statement]});}
   return route.fulfill({json:{complete:true,selectedCount:0,selectedSha256:'b'.repeat(64),accountId:url.searchParams.get('accountId'),from:statement.periodFrom,to:statement.periodTo,rows:[],totals:[],coverage:[]}});
  });
  await page.goto('/app?view=connections');
  const workspace=await waitForTenantView(page,'connections');
  const summary=workspace.locator('summary').filter({hasText:t('cost.title')}),disclosure=summary.locator('..');
  await summary.click();await expect(disclosure.getByText(t('cost.empty'),{exact:true})).toBeVisible();
  await disclosure.getByRole('combobox',{name:t('cost.account'),exact:true}).selectOption(accountA);
  const panel=disclosure.getByRole('region',{name:t('cost.statement.title'),exact:true});
  const exportButton=panel.getByRole('button',{name:t('cost.statement.export'),exact:true});
  const retry=panel.getByRole('button',{name:t('cost.retry'),exact:true});
  const amount=panel.getByText('USD '+statement.amount,{exact:true});

  // A rejected history read shows only the generic message and keeps export unavailable.
  await expect(panel.getByRole('alert')).toContainText(t('cost.failed'));
  await expect(page.getByText(secret)).toHaveCount(0);
  await expect(panel.getByText(t('cost.statement.empty'),{exact:true})).toHaveCount(0);
  await expect(exportButton).toBeDisabled();
  expect(listReads).toBe(1);
  await expect(disclosure).toHaveJSProperty('open',true);
  expect((await (await axeOnReady(page,'#main-content details[open]')).analyze()).violations).toEqual([]);
  listFails=false;await retry.click();
  await expect(amount).toBeVisible();await expect(panel.getByRole('alert')).toHaveCount(0);await expect(exportButton).toBeEnabled();
  expect(listReads).toBe(2);

  // A failed breakdown read stays inside the detail region and a fresh open recovers.
  const details=panel.getByRole('button',{name:t('cost.statement.details'),exact:true});
  const detail=panel.getByRole('region',{name:t('cost.statement.details'),exact:true});
  await pressWhenReady(details,'Enter');
  await expect(detail.getByRole('alert')).toHaveText(t('cost.failed'));
  await expect(page.getByText(secret)).toHaveCount(0);await expect(amount).toBeVisible();
  expect(detailReads).toBe(1);
  detailFails=false;await detail.getByRole('button',{name:t('cost.statement.closeDetails'),exact:true}).click();await expect(detail).toHaveCount(0);
  await pressWhenReady(details,'Enter');
  await expect(detail.getByText('USD '+publication.estimatedAmount,{exact:true})).toBeVisible();await expect(detail.getByRole('alert')).toHaveCount(0);
  expect(detailReads).toBe(2);
  await detail.getByRole('button',{name:t('cost.statement.closeDetails'),exact:true}).click();await expect(detail).toHaveCount(0);

  // A rejected export saves no file, shows the generic message and retry reloads the history.
  await exportButton.click();
  await expect(panel.getByRole('alert')).toContainText(t('cost.failed'));
  await expect(page.getByText(secret)).toHaveCount(0);
  expect(exportReads).toBe(1);expect(downloads).toBe(0);
  exportFails=false;await retry.click();
  await expect(panel.getByRole('alert')).toHaveCount(0);await expect(amount).toBeVisible();
  expect(listReads).toBe(3);
  const downloaded=page.waitForEvent('download');await exportButton.click();
  const file=await downloaded;expect(file.suggestedFilename()).toBe('wasalx-cost-statements.csv');expect(await downloadText(file)).toBe(csv);
  expect(exportReads).toBe(2);expect(downloads).toBe(1);
  expect(errors).toEqual([]);
 });
}
