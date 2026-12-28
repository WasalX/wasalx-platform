import {openPlatformWorkspace} from "../support/platform-console.mjs";
import { axeOnReady, pressWhenReady, readStableLayout, readyBoundingBox } from "../helpers/browser-readiness.mjs";
import {expect,test,type Page,type Route,type Locator} from '@playwright/test';
import {captureViewport} from './viewport-capture';
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {getMessages} from '../../lib/i18n/messages/index';
import {createTranslator} from '../../lib/i18n/translate';
import {formatNumber} from '../../lib/i18n/format';
import type {MetaCostTariffInput,MetaCostSelectorEvidence} from '../../packages/core/src/meta-cost';
import { requireSignedOperatorFixture } from './fixture-prerequisites.mjs';

// A signed operator session opens the real platform. Only cost and metering APIs are mocked.
const locale=process.env.WASALX_E2E_LOCALE==='ar'?'ar':'en';
const browserLocale=locale==='ar'?'en-US':'ar-SA';
const t=createTranslator<Readonly<Record<string,string>>>(getMessages(locale));
const platformUrl=process.env.WASALX_E2E_PLATFORM_URL;
const tenant=process.env.WASALX_E2E_PLATFORM_TENANT_ID??'',tenantName=process.env.WASALX_E2E_PLATFORM_TENANT_NAME??'';
test.use({locale:browserLocale});
test.beforeAll(() => requireSignedOperatorFixture({ tenantId: true, tenantName: true }));
const uuid=(n:number)=>`31000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const account=uuid(1),otherAccount=uuid(2),tariffId=uuid(3),statementId=uuid(4),policyA=uuid(5),policyB=uuid(6),terms=uuid(7);
const from='2026-10-01T00:00:00.000Z',to='2026-11-01T00:00:00.000Z';
const root=()=>`/api/platform-console/meta-costs/tenants/${tenant}`;
const file=(value:unknown,name='current.json')=>({name,mimeType:'application/json',buffer:Buffer.from(JSON.stringify(value))});
const tariff=():MetaCostTariffInput=>({tenantId:tenant,accountId:account,purpose:'CUSTOMER_TARIFF',evidenceMode:'SIMULATED',sourceSha256:'a'.repeat(64),currency:'USD',minorUnits:2,timezone:'UTC',effectiveFrom:from,effectiveTo:to,rounding:'LINE',product:'CLOUD_API',unit:'DELIVERED_MESSAGE',pricingModel:'PMP',policyFamily:'ORDINARY_BUSINESS_MESSAGING',commercialTermsVersionId:terms,rates:[{category:'utility',pricingType:'regular',billable:true,schedule:'ORDINARY',market:'SA',tier:'ALL',unitPrice:'0.123456789012'}]});
const selector:MetaCostSelectorEvidence={sourceSha256:'b'.repeat(64),evidenceMode:'SIMULATED',product:'CLOUD_API',unit:'DELIVERED_MESSAGE',policyFamily:'ORDINARY_BUSINESS_MESSAGING',market:'SA',marketBasis:'AUTHORITATIVE_EFFECT_MARKET',schedule:'ORDINARY',applicabilityFrom:from,applicabilityTo:to,tier:'ALL',tierBasis:'APPROVED_PROVISIONAL_REFERENCE',timeBasis:'PROVIDER_DELIVERED_TIMESTAMP'};
type Write={path:string;key:string;body:Record<string,unknown>};
type Tariff={id:string;state:string;definition:MetaCostTariffInput;definition_sha256:string;supersedes_id:null;created_at:string;accepted_policies:Array<{id:string;createdAt:string}>};
function row(n:number){return{id:uuid(1000+n),deliveryId:uuid(2000+n),accountId:account,purpose:'UPSTREAM_REFERENCE',evidenceMode:'SIMULATED',state:'ESTIMATED',reason:'PROVISIONAL_RATE',delivered:true,reportedFree:false,deliveredAt:'2026-10-08T09:00:00.000Z',observedAt:'2026-10-08T09:00:00.000Z',tariffVersionId:null,currency:'USD',minorUnits:2,rounding:'LINE',unroundedAmount:'0.123456789012',amount:'0.12',evidenceRedacted:false,inputSha256:'c'.repeat(64),receiptSetSha256:'d'.repeat(64),admissionSha256:'e'.repeat(64),admissionDigestFormat:'pg-jsonb-text-v1',paymentMode:'CUSTOMER',payerState:'UNVERIFIED',timeBasis:'PROVIDER_DELIVERED_TIMESTAMP'};}
const description=()=>({schemaVersion:1,basisKind:'CUSTOMER_TARIFF_DERIVATION',accountId:account,policyVersionId:policyA,commercialTermsVersionId:terms,periodFrom:from,periodTo:to,timezone:'UTC',currency:'USD',minorUnits:2,tariffVersionId:tariffId,upstreamStatementVersionIds:[uuid(8)]});
function statementDetail(){return{id:statementId,version:3,state:'SOURCE_READY',purpose:'CUSTOMER_CHARGE',evidenceMode:'SIMULATED',currency:'USD',periodFrom:from,periodTo:to,sourceState:'NONE',description:description(),inputSha256:'f'.repeat(64),originalSha256:null,originalByteSize:null,originalMime:null,writeAttemptId:uuid(9),writeDisposition:'UNKNOWN',scanSha256:null,currentHeadId:null,priorAdjustments:[],verificationSha256:null,previewSha256:null,preview:null,publication:null,privacyReviews:[]};}
async function setup(page:Page){
 // The first filechooser listener enables interception asynchronously; subscribe before navigation so a keyboard-opened chooser is never missed.
 page.on('filechooser',()=>undefined);
 const errors:string[]=[],expected:Array<{url:string;status:number}>=[];page.on('pageerror',error=>errors.push(error.message));
 page.on('console',message=>{if(message.type()!=='error')return;const i=expected.findIndex(x=>x.url===message.location().url&&message.text().includes(String(x.status)));if(i>=0)expected.splice(i,1);else errors.push(message.text());});
 const rows=Array.from({length:101},(_,i)=>row(i)),tariffs:Tariff[]=[],writes:Write[]=[];
 let onWrite:(route:Route,write:Write)=>Promise<void>=async route=>{await route.fulfill({json:{ok:true}});};
 await page.route(`**/api/platform-console/metering/tenants/${tenant}`,route=>route.fulfill({json:{tenant:{id:tenant,name:tenantName},from,to,usage:[],quotas:[]}}));
 await page.route(url=>url.pathname===root()||url.pathname.startsWith(root()+"/"),async route=>{
  const url=new URL(route.request().url());
  if(route.request().method()!=='GET'){
   const write={path:url.pathname,key:route.request().headers()['idempotency-key']??'',body:route.request().postDataJSON() as Record<string,unknown>};
   expect(write.key).toMatch(/^[0-9a-f-]{36}$/u);writes.push(write);return onWrite(route,write);
  }
  if(url.pathname===`${root()}/statements`)return route.fulfill({json:{statements:url.searchParams.get('accountId')===account?[statementDetail()]:[]}});
  if(url.pathname===`${root()}/statements/${statementId}`)return route.fulfill({json:statementDetail()});
  if(url.pathname!==root())throw Error('Unexpected mocked cost path');
  const selected=url.searchParams.get('accountId');return route.fulfill({json:{complete:true,selectedCount:selected===account?rows.length:0,selectedSha256:'1'.repeat(64),accountId:selected==='unattributed'?null:selected,from:url.searchParams.get('from'),to:url.searchParams.get('to'),rows:selected===account?rows:[],totals:[],coverage:[],tariffs:selected===account?tariffs:[],accounts:[{id:account,names:['Cost account']},{id:otherAccount,names:['Other cost account']}]}});
 });
 const origin=new URL(platformUrl!).origin;
 await page.context().addCookies([{name:'wasalx_locale',value:locale,url:origin}]);
 await test.step("Navigate to platform tenants",()=>page.goto(platformUrl!));
 await test.step("Open the workspace",()=>openPlatformWorkspace(page,tenantName));
 await page.getByRole('main').getByRole('link',{name:t('operator.navigation.costs'),exact:true}).click();
 const dialog=page.getByRole('main').locator('#costs');await expect(dialog).toBeVisible();
 await expect(dialog.getByRole('combobox',{name:t('platform.form.workspace'),exact:true}).locator('option:checked')).toHaveText(tenantName);
 await dialog.getByRole('combobox',{name:t('cost.account'),exact:true}).selectOption(account);
 await dialog.getByRole('combobox',{name:t('officialAdmin.costs.month'),exact:true}).selectOption('custom');
 await dialog.getByLabel(t('cost.from'),{exact:true}).fill(from.slice(0,16));await dialog.getByLabel(t('cost.to'),{exact:true}).fill(to.slice(0,16));
 const management=dialog.getByRole('region',{name:t('cost.manage.title'),exact:true});await expect(management).toBeVisible();
 const statement=dialog.getByRole('region',{name:t('cost.statement.manage'),exact:true});
 return{dialog,management,statement,rows,tariffs,writes,errors,expected,setWrite:(fn:typeof onWrite)=>{onWrite=fn;}};
}
async function enabled(locator:Locator){return await locator.count()>0&&await locator.isEnabled();}

/** Prices and statements open one row or form at a time. */
async function openTool(toggle:Locator){
 await expect(toggle).toHaveAttribute('aria-expanded','false');
 await pressWhenReady(toggle,'Enter');
 await expect(toggle).toHaveAttribute('aria-expanded','true');
}
const addPrices=(management:Locator)=>openTool(management.getByRole('button',{name:t('operatorTools.prices.add'),exact:true}));
const addStatement=(statement:Locator)=>openTool(statement.getByRole('button',{name:t('operatorTools.statements.add'),exact:true}));
const openReassess=(management:Locator)=>management.locator('summary').filter({hasText:t('cost.manage.reassess')}).click();
const statementRow=(statement:Locator)=>statement.locator(`button[data-record="${statementId}"]`);

async function chooseCostFile(page:Page,field:Locator,name:string,upload:ReturnType<typeof file>,direction:'ltr'|'rtl'){
 const input=field.getByLabel(name,{exact:true});
 const action=field.getByText(name,{exact:true}),status=field.getByRole('status');
 await expect(input).toHaveAccessibleName(name);
 await expect(input).toHaveAttribute('accept','.json,application/json');
 await expect(action).toBeVisible();
 await expect(status).toBeVisible();
 await expect(status).toHaveText(t('cost.manage.noFile'));
 await expect(input).toHaveAccessibleDescription(t('cost.manage.noFile'));
 await input.focus();await page.keyboard.press('Shift+Tab');await expect(input).not.toBeFocused();
 await page.keyboard.press('Tab');await expect(input).toBeFocused();
 await expect(action).toHaveCSS('outline-style','solid');await expect(action).toHaveCSS('outline-width','2px');
 const [chooser]=await Promise.all([page.waitForEvent('filechooser'),pressWhenReady(input, 'Enter', { alreadyFocused: true })]);
 expect(chooser.isMultiple()).toBe(false);
 await chooser.setFiles(upload);
 const selected=`${t('cost.manage.selectedFile')} ${upload.name}`;
 await expect(status).toHaveText(selected);
 await expect(status.locator('bdi')).toHaveCSS('direction',direction);
 await expect(input).toHaveAccessibleDescription(selected);
 return input;
}

test('operator cost drafts, accepted activation and every bounded reassessment page remain reachable',async({page},info)=>{
 const h=await test.step("Open cost management",()=>setup(page));const reassess=h.management.getByRole('group',{name:t('cost.manage.reassess'),exact:true});
 const ratePreview=h.management.getByRole('group',{name:t('cost.manage.tariff'),exact:true});
 await test.step("Check cost reassessment navigation",async()=>{
  await openReassess(h.management);
  await expect(page.locator('html')).toHaveAttribute('lang',locale);
  await expect(page.locator('html')).toHaveAttribute('dir',locale==='ar'?'rtl':'ltr');
  expect(await page.evaluate(()=>navigator.language)).toBe(browserLocale);
  await expect(h.dialog.getByRole('navigation',{name:t('cost.pages'),exact:true})).toHaveCount(1);
  await expect(reassess.getByRole('navigation',{name:t('cost.manage.reassessPages'),exact:true})).toBeVisible();
 });
 h.setWrite(async(route,write)=>{
  if(write.path===`${root()}/tariffs`){expect(write.body).toEqual({definition:tariff(),supersedesId:null});h.tariffs.push({id:tariffId,state:'DRAFT',definition:tariff(),definition_sha256:'2'.repeat(64),supersedes_id:null,created_at:from,accepted_policies:[{id:policyA,createdAt:from},{id:policyB,createdAt:to}]});}
  else if(write.path.endsWith('/activate')){expect(write.body).toEqual({expectedDefinitionSha256:'2'.repeat(64),policyVersionId:policyB});h.tariffs[0]!.state='ACTIVE';}
  await route.fulfill({json:{ok:true}});
 });
 const rateInput=await test.step("Load cost tariff preview",async()=>{
  await addPrices(h.management);
  const rateInput=await chooseCostFile(page,ratePreview,t('cost.manage.rateFile'),file(tariff(),'rates-نوفمبر.json'),'ltr');
  await expect(h.management.getByRole('table',{name:t('cost.manage.preview'),exact:true})).toContainText('USD 0.123456789012');
  return rateInput;
 });
 await test.step("Check cost preview keyboard",async()=>{
  const tableScroll=h.management.getByRole("region",{name:t("cost.manage.preview"),exact:true});
  await tableScroll.focus();await page.keyboard.press("Shift+Tab");await expect(tableScroll).not.toBeFocused();
  await page.keyboard.press("Tab");await expect(tableScroll).toBeFocused();
  await expect(tableScroll).toHaveCSS("outline-style","solid");await expect(tableScroll).toHaveCSS("outline-width","2px");
  const scroll=await tableScroll.evaluate(element=>({left:element.scrollLeft,max:element.scrollWidth-element.clientWidth,rtl:getComputedStyle(element).direction==="rtl"}));
  // #1458: at 390 px the tariff preview stacks into cards, so the price fits without sideways scroll; the wide-table keyboard-scroll guard lives in the tablet-820 case below.
  if(info.project.name==="mobile-390"){
   expect(scroll.max,"the stacked tariff preview must not scroll sideways at 390 px").toBeLessThanOrEqual(1);
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),"the page must not scroll sideways at 390 px").toBeLessThanOrEqual(1);
   const rowDisplay=await tableScroll.locator("tbody tr").first().evaluate(row=>getComputedStyle(row).display);
   expect(rowDisplay,"tariff preview rows stack as grid cards at 390 px").toBe("grid");
   const priceCell=tableScroll.getByText("USD 0.123456789012",{exact:true});
   await expect(priceCell,"tariff preview price is wholly on screen at 390 px").toBeInViewport({ratio:1});
   const [regionBox,priceBox]=await Promise.all([readyBoundingBox(tableScroll),readyBoundingBox(priceCell)]);
   expect(priceBox!.x).toBeGreaterThanOrEqual(regionBox!.x-1);
   expect(priceBox!.x+priceBox!.width).toBeLessThanOrEqual(regionBox!.x+regionBox!.width+1);
  }
  if(scroll.max>1){
   const key=scroll.rtl?(scroll.left>-scroll.max+1?"ArrowLeft":"ArrowRight"):(scroll.left<scroll.max-1?"ArrowRight":"ArrowLeft");
   await page.keyboard.press(key);
   await expect.poll(()=>tableScroll.evaluate(element=>element.scrollLeft)).not.toBe(scroll.left);
  }
  await info.attach(`cost-preview-keyboard-${locale}-${info.project.name}`,{body:await captureViewport(page,tableScroll),contentType:"image/png"});
 });
 await test.step("Audit cost preview",async()=>{
  expect((await (await axeOnReady(page, "#costs")).analyze()).violations).toEqual([]);
 });
 await test.step("Save and activate cost tariff",async()=>{
  expect(h.writes).toHaveLength(0);await pressWhenReady(h.management.getByRole('button',{name:t('cost.manage.saveDraft'),exact:true}),'Enter');
  // Saving closes the form; opening it again starts without the saved file.
  await expect(rateInput).toHaveCount(0);
  const add=h.management.getByRole('button',{name:t('operatorTools.prices.add'),exact:true});
  await expect(add).toBeFocused();
  await addPrices(h.management);
  await expect(rateInput).toHaveValue('');
  await expect(rateInput).toHaveAccessibleDescription(t('cost.manage.noFile'));
  await expect(h.management.getByRole('button',{name:t('cost.manage.saveDraft'),exact:true})).toHaveCount(0);
  await pressWhenReady(add,'Enter');await expect(rateInput).toHaveCount(0);
  await openTool(h.management.locator(`button[data-record="${tariffId}"]`));
  const activation=h.management.getByRole('button',{name:t('cost.manage.activate'),exact:true});await expect(activation).toBeDisabled();
  await h.management.getByRole('combobox',{name:t('cost.manage.acceptance'),exact:true}).selectOption(policyB);await pressWhenReady(activation,'Enter');await expect(activation).toHaveCount(0);
  await expect(h.management.locator('article')).toContainText(t('operatorTools.state.inUse'));
 });
 const checks=()=>reassess.getByRole('checkbox');
 const last=reassess.getByRole('checkbox').last();
 const selectedButton=()=>reassess.getByRole('button',{name:new RegExp(t('cost.manage.reassessSelected',{count:'\\d+'}).replace('\\d+','.+'))});
 const clearSelector=reassess.getByLabel(t('cost.manage.clearSelector'),{exact:true});
 const checkedRows=reassess.getByRole('checkbox',{checked:true,name:new RegExp(t('cost.manage.message',{count:'.+'}))});
 const waitForReassessment=async()=>{
  await expect(checkedRows).toHaveCount(0);
  await expect(clearSelector).toBeEnabled();
 };
 // First page: 100 effects, plus the explicit withdraw checkbox outside selection.
 const effectChecks=reassess.getByRole('checkbox');
 await test.step("Select first-page cost effects",async()=>{
  expect(await checks().count()).toBe(101);
  const progress={type:'wasalx-operator:checkedCostEffects',description:'0'};
  info.annotations.push(progress);
  for(let i=1;i<=100;i++){
   await effectChecks.nth(i).check();
   progress.description=String(i);
  }
 });
 await test.step("Submit first-page cost reassessment",async()=>{
  await selectedButton().click();await expect.poll(()=>h.writes.length).toBe(3);
  const firstItems=h.writes[2]!.body.items as Array<Record<string,unknown>>;expect(firstItems).toHaveLength(100);expect(firstItems.every(x=>!Object.hasOwn(x,'selectorEvidence'))).toBe(true);
  await waitForReassessment();
 });
 const selectorInput=await test.step("Reassess final cost effect with selector",async()=>{
  await pressWhenReady(reassess.getByRole('button',{name:t('cost.next'),exact:true}),'Enter');
  await expect(last).toHaveAccessibleName(new RegExp(t('cost.manage.message',{count:formatNumber(101,locale)})));
  await pressWhenReady(last, 'Space');
  const selectorInput=await chooseCostFile(page,reassess,t('cost.manage.selectorFile'),file(selector,'أدلة-2026.json'),'rtl');
  await selectedButton().click();await expect.poll(()=>h.writes.length).toBe(4);
  expect(h.writes[3]!.body.items).toEqual([{deliveryId:h.rows[100]!.deliveryId,expectedHeadId:h.rows[100]!.id,selectorEvidence:selector}]);
  await waitForReassessment();
  return selectorInput;
 });
 await test.step("Withdraw cost selector evidence",async()=>{
  await expect(last).not.toBeChecked();
  await last.check();await clearSelector.check();
  await expect(selectorInput).toHaveValue('');
  await expect(selectorInput).toHaveAccessibleDescription(t('cost.manage.noFile'));
  await selectedButton().click();await expect.poll(()=>h.writes.length).toBe(5);
  expect(h.writes[4]!.body.items).toEqual([{deliveryId:h.rows[100]!.deliveryId,expectedHeadId:h.rows[100]!.id,selectorEvidence:null}]);
  await waitForReassessment();
 });
 const unchanged=await test.step("Select cost effects before refresh",async()=>{
  await reassess.getByRole('button',{name:t('cost.previous'),exact:true}).click();await effectChecks.nth(1).check();await effectChecks.nth(2).check();
  const unchanged=h.rows[1]!.id;h.rows[0]!.id=uuid(8000);
  return unchanged;
 });
 await test.step("Wait for changed cost heads",async()=>{
  const refresh=page.waitForResponse(r=>new URL(r.url()).pathname===root()&&r.request().method()==='GET');await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await refresh;
 });
 await test.step("Reject stale cost reassessment",async()=>{
  await expect(effectChecks.nth(1)).not.toBeChecked();await expect(effectChecks.nth(2)).toBeChecked();
  let rejected=false;h.setWrite(async(route,write)=>{expect((write.body.items as Array<{expectedHeadId:string}>)[0]!.expectedHeadId).toBe(unchanged);rejected=true;h.expected.push({url:route.request().url(),status:409});await route.fulfill({status:409,json:{error:'PRIVATE_HEAD_CONFLICT'}});});
  await selectedButton().click();await expect(h.dialog.getByRole('alert')).toContainText(t('cost.manage.failed'));expect(rejected).toBe(true);await expect(page.getByText('PRIVATE_HEAD_CONFLICT')).toHaveCount(0);
  await expect(clearSelector).toBeEnabled();
 });
 await test.step("Audit final cost reassessment",async()=>{
  expect(h.writes.filter(x=>x.path.endsWith('/reassess')).every(x=>(x.body.items as unknown[]).length<=100)).toBe(true);
  expect((await (await axeOnReady(page, "#costs")).analyze()).violations).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
  await info.attach(`cost-operator-${locale}-${info.project.name}`,{body:await captureViewport(page,h.management),contentType:'image/png'});expect(h.expected).toEqual([]);expect(h.errors).toEqual([]);
 });
});

test('statement file replacements invalidate all four imported actions and stale read completions',async({page},info)=>{
 await page.addInitScript(()=>{const original=File.prototype.text;const controls={release:undefined as undefined|(()=>void),finished:false};Object.assign(window,{costFileRead:controls});File.prototype.text=function(){if(this.name!=='delayed.json')return original.call(this);return new Promise(resolve=>{controls.finished=false;controls.release=()=>{void original.call(this).then(value=>{resolve(value);controls.finished=true;});};});};});
 const h=await setup(page);
 await test.step('Open the statement and the new statement form',async()=>{await addStatement(h.statement);await openTool(statementRow(h.statement));});
 await expect(h.statement.getByRole('button',{name:t('cost.statement.recordReview'),exact:true})).toBeDisabled();
 await h.statement.locator('summary').filter({hasText:t('cost.statement.retention')}).click();await h.statement.locator('summary').filter({hasText:t('cost.statement.recovery')}).click();
 const review={expectedVersion:3,expectedInputSha256:'f'.repeat(64),expectedCurrentHeadId:null,reviewSha256:'3'.repeat(64),subjectCoverage:'VERIFIED_NO_SUBJECT_DATA',subjectRefs:[],priorAdjustments:[],originalSha256:null};
 const retention={expectedVersion:1,sourceDays:2,recordDays:10,basisSha256:'4'.repeat(64),policyVersionId:policyA,commercialTermsVersionId:terms};
 const recovery={expectedVersion:3,originalSha256:null,writeAttemptId:uuid(9),scanSha256:null,outcome:'UNKNOWN',terminalDispositionEvidenceSha256:null};
 const kinds=[{input:'descriptionFile',action:'reserve',valid:description()},{input:'reviewFile',action:'recordReview',valid:review},{input:'recoveryFile',action:'recordDisposition',valid:recovery},{input:'retentionFile',action:'approveRetention',valid:retention}];
 for(const item of kinds){
  const input=h.statement.getByLabel(t(`cost.statement.${item.input}`),{exact:true}),action=h.statement.getByRole('button',{name:t(`cost.statement.${item.action}`),exact:true});
  const valid=async()=>{await input.setInputFiles(file(item.valid));if(item.input==='reviewFile')await h.statement.getByLabel(t('cost.statement.confirmReview'),{exact:true}).check();await expect.poll(()=>enabled(action)).toBe(true);};
  for(const invalid of [{name:'malformed.json',mimeType:'application/json',buffer:Buffer.from('{')},file([],'shape.json'),{name:'oversized.json',mimeType:'application/json',buffer:Buffer.alloc(524_289,32)}]){
   await valid();await input.setInputFiles(invalid);await expect.poll(()=>enabled(action)).toBe(false);await expect(h.statement.getByLabel(t('cost.statement.confirmReview'),{exact:true})).not.toBeChecked();expect(h.writes).toHaveLength(0);
  }
  await valid();await input.setInputFiles(file(item.valid,'delayed.json'));
  await expect.poll(()=>page.evaluate(()=>Boolean((window as unknown as {costFileRead:{release?:()=>void}}).costFileRead.release))).toBe(true);
  await input.setInputFiles(file([],'new-invalid.json'));await page.evaluate(()=>{const c=(window as unknown as {costFileRead:{release?:()=>void}}).costFileRead;c.release?.();c.release=undefined;});
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {costFileRead:{finished:boolean}}).costFileRead.finished)).toBe(true);
  await expect.poll(()=>enabled(action)).toBe(false);expect(h.writes).toHaveLength(0);
 }
 // Syntactically valid wrong-binding review/recovery cannot submit either.
 await h.statement.getByLabel(t('cost.statement.reviewFile'),{exact:true}).setInputFiles(file({...review,expectedInputSha256:'5'.repeat(64)}));await h.statement.getByLabel(t('cost.statement.confirmReview'),{exact:true}).check();await expect(h.statement.getByRole('button',{name:t('cost.statement.recordReview'),exact:true})).toBeDisabled();
 await h.statement.getByLabel(t('cost.statement.recoveryFile'),{exact:true}).setInputFiles(file({...recovery,expectedVersion:4}));await expect(h.statement.getByRole('button',{name:t('cost.statement.recordDisposition'),exact:true})).toBeDisabled();
 await h.statement.getByLabel(t('cost.statement.descriptionFile'),{exact:true}).setInputFiles(file({...description(),accountId:otherAccount}));await expect(h.statement.getByRole('button',{name:t('cost.statement.reserve'),exact:true})).toHaveCount(0);
 // Retention authority is server-owned. UI scope change invalidates its imported
 // action; a syntactically valid foreign policy is not declared client-verified.
 await h.statement.getByLabel(t('cost.statement.retentionFile'),{exact:true}).setInputFiles(file(retention));await expect(h.statement.getByRole('button',{name:t('cost.statement.approveRetention'),exact:true})).toBeEnabled();
 await h.dialog.getByLabel(t('cost.from'),{exact:true}).fill('2026-09-01T00:00');await expect(h.statement.getByRole('button',{name:t('cost.statement.approveRetention'),exact:true})).toHaveCount(0);
 expect(h.writes).toHaveLength(0);expect(h.errors).toEqual([]);
 await info.attach(`cost-imports-${locale}-${info.project.name}`,{body:await captureViewport(page,h.statement),contentType:'image/png'});

 await test.step("Cancel, recover a stale upload, and download the original statement", async () => {
  const source = file({ statement: "synthetic" }, "statement.json");
  const original = {
   originalSha256: createHash("sha256").update(source.buffer).digest("hex"),
   originalByteSize: source.buffer.length,
   originalMime: source.mimeType,
  };
  const detailPath = root() + "/statements/" + statementId;
  const sourcePath = detailPath + "/source";
  const transfers: string[] = [];
  const detailVersions: number[] = [];
  let version = 3;
  let sourceState = "RESERVED";
  await page.route(url => url.pathname === detailPath, route => {
   detailVersions.push(version);
   return route.fulfill({ json: { ...statementDetail(), ...original, sourceState, version } });
  });
  await page.route(url => url.pathname === sourcePath, route => {
   const request = route.request();
   transfers.push(request.method());
   if (request.method() === "GET") return route.fulfill({ body: source.buffer, contentType: source.mimeType });
   expect(request.method()).toBe("PUT");
   expect(request.postDataBuffer()).toEqual(source.buffer);
   expect(request.headers()["content-type"]).toBe(source.mimeType);
   expect(request.headers()["x-wasalx-platform-csrf"]).toBeTruthy();
   if (version++ === 3) {
    h.expected.push({ url: request.url(), status: 409 });
    return route.fulfill({ status: 409, json: { error: "Statement version changed" } });
   }
   sourceState = "READY";
   return route.fulfill({ json: { id: statementId, state: sourceState } });
  });
  await h.dialog.getByLabel(t("cost.from"), { exact: true }).fill(from.slice(0, 16));
  const toggle = statementRow(h.statement);
  if ((await toggle.getAttribute("aria-expanded")) === "true") await toggle.click();
  await openTool(toggle);
  const upload = h.statement.getByLabel(t("cost.statement.original"), { exact: true });
  const chooser = page.waitForEvent("filechooser");
  await h.statement.getByText(t("cost.statement.original"), { exact: true }).click();
  await (await chooser).setFiles([]);
  await expect(upload).toHaveValue("");
  expect(transfers).toEqual([]);
  await upload.setInputFiles(source);
  await expect(h.statement.getByRole("alert")).toHaveText(t("cost.statement.transferUnknown"));
  await expect.poll(() => detailVersions.at(-1)).toBe(4);
  expect(transfers).toEqual(["PUT"]);
  await upload.setInputFiles([]);
  await upload.setInputFiles(source);
  const downloadOriginal = h.statement.getByRole("button", { name: t("cost.statement.downloadOriginal"), exact: true });
  await expect(downloadOriginal).toBeEnabled();
  const downloaded = page.waitForEvent("download");
  await downloadOriginal.click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe("cost-source.json");
  expect(await readFile((await download.path())!)).toEqual(source.buffer);
  expect(transfers).toEqual(["PUT", "PUT", "GET"]);
  expect(h.errors).toEqual([]);
 });
});

for(const kind of ['tariff','statement'] as const)test(`operator ${kind} uncertainty retains the original parent path body and key across scope changes`,async({page})=>{
 const h=await setup(page);let original:Write|undefined;
 h.setWrite(async(route,write)=>{if(!original){original=structuredClone(write);h.expected.push({url:route.request().url(),status:502});return route.fulfill({status:502,json:{error:'Platform response is unavailable; reconcile the original operation'}});}expect(write).toEqual(original);await route.fulfill({json:{duplicate:true,id:kind==='tariff'?tariffId:statementId}});});
 if(kind==='tariff'){await addPrices(h.management);await h.management.getByLabel(t('cost.manage.rateFile'),{exact:true}).setInputFiles(file(tariff()));await h.management.getByRole('button',{name:t('cost.manage.saveDraft'),exact:true}).click();}
 else{await addStatement(h.statement);await h.statement.getByLabel(t('cost.statement.descriptionFile'),{exact:true}).setInputFiles(file(description()));await h.statement.getByRole('button',{name:t('cost.statement.reserve'),exact:true}).click();}
 const reconcile=h.dialog.getByRole('button',{name:t('cost.manage.reconcile'),exact:true});await expect(reconcile).toBeVisible();expect(h.writes).toHaveLength(1);
 await h.dialog.getByRole('combobox',{name:t('cost.account'),exact:true}).selectOption(otherAccount);await h.dialog.getByLabel(t('cost.from'),{exact:true}).fill('2026-09-01T00:00');
 await addPrices(h.management);await openReassess(h.management);
 await expect(h.dialog.getByLabel(t('cost.manage.rateFile'),{exact:true})).toBeDisabled();
 await expect(h.dialog.getByLabel(t('cost.manage.selectorFile'),{exact:true})).toBeDisabled();expect(h.writes).toHaveLength(1);
 await pressWhenReady(reconcile,'Enter');await expect(reconcile).toHaveCount(0);expect(h.writes).toHaveLength(2);expect(h.writes[1]).toEqual(h.writes[0]);
 expect(original?.path).toBe(`${root()}/${kind==='tariff'?'tariffs':'statements'}`);expect(original?.body).toEqual(kind==='tariff'?{definition:tariff(),supersedesId:null}:description());expect(h.expected).toEqual([]);expect(h.errors).toEqual([]);
});

test('operator tariff and selector replacement reads never submit stale imported input',async({page})=>{
 await page.addInitScript(()=>{const original=File.prototype.text;const controls={release:undefined as undefined|(()=>void),finished:false};Object.assign(window,{costImportRead:controls});
  File.prototype.text=function(){if(this.name!=='delayed.json')return original.call(this);return new Promise(resolve=>{controls.finished=false;controls.release=()=>{void original.call(this).then(value=>{resolve(value);controls.finished=true;});};});};});
 const h=await setup(page),reassess=h.management.getByRole('group',{name:t('cost.manage.reassess'),exact:true});
 await addPrices(h.management);await openReassess(h.management);
 for(const kind of ['tariff','selector'] as const){
  const input=h.management.getByLabel(t(kind==='tariff'?'cost.manage.rateFile':'cost.manage.selectorFile'),{exact:true});
  const action=()=>kind==='tariff'?h.management.getByRole('button',{name:t('cost.manage.saveDraft'),exact:true}):reassess.getByRole('button',{name:t('cost.manage.reassessSelected',{count:formatNumber(1,locale)}),exact:true});
  const a=kind==='tariff'?tariff():selector,b=kind==='tariff'?{...tariff(),sourceSha256:'9'.repeat(64),rates:[{...tariff().rates[0]!,unitPrice:'0.222222222222'}]}:{...selector,sourceSha256:'9'.repeat(64),market:'AE'};
  if(kind==='selector')await reassess.getByRole('checkbox').nth(1).check();
  const valid=async()=>{await input.setInputFiles(file(a));await expect.poll(()=>enabled(action())).toBe(true);};
  const before=h.writes.length;
  for(const invalid of [{name:'bad.json',mimeType:'application/json',buffer:Buffer.from('{')},{name:'oversized.json',mimeType:'application/json',buffer:Buffer.alloc(65537,32)}]){
   await valid();await input.setInputFiles(invalid);await expect.poll(()=>enabled(action())).toBe(false);expect(h.writes).toHaveLength(before);
  }
  await valid();await input.setInputFiles([]);await expect.poll(()=>enabled(action())).toBe(false);expect(h.writes).toHaveLength(before);
  await valid();await input.setInputFiles(file(b,'delayed.json'));
  await expect.poll(()=>page.evaluate(()=>Boolean((window as unknown as {costImportRead:{release?:()=>void}}).costImportRead.release))).toBe(true);
  await expect.poll(()=>enabled(action())).toBe(false);expect(h.writes).toHaveLength(before);
  await input.setInputFiles({name:'new-invalid.json',mimeType:'application/json',buffer:Buffer.from('{')});
  await page.evaluate(()=>{const c=(window as unknown as {costImportRead:{release?:()=>void}}).costImportRead;c.release?.();c.release=undefined;});
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {costImportRead:{finished:boolean}}).costImportRead.finished)).toBe(true);
  await expect.poll(()=>enabled(action())).toBe(false);expect(h.writes).toHaveLength(before);
  // An older delayed A cannot overwrite current valid B or its feedback.
  await input.setInputFiles(file(a,'delayed.json'));
  await expect.poll(()=>page.evaluate(()=>Boolean((window as unknown as {costImportRead:{release?:()=>void}}).costImportRead.release))).toBe(true);
  await input.setInputFiles(file(b));await expect.poll(()=>enabled(action())).toBe(true);
  await page.evaluate(()=>{const c=(window as unknown as {costImportRead:{release?:()=>void}}).costImportRead;c.release?.();c.release=undefined;});
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {costImportRead:{finished:boolean}}).costImportRead.finished)).toBe(true);
  await action().click();await expect.poll(()=>h.writes.length).toBe(before+1);
  expect(kind==='tariff'?h.writes.at(-1)!.body.definition:(h.writes.at(-1)!.body.items as Array<{selectorEvidence:unknown}>)[0]!.selectorEvidence).toEqual(b);
 }
 expect(h.errors).toEqual([]);expect(h.expected).toEqual([]);
});

test(
  "tablet operator reassesses the final simulated cost effect",
  { tag: ["@tablet", "@tablet-only"] },
  async ({ page }) => {
    const h = await setup(page);
    expect(page.viewportSize()?.width).toBe(820);
    await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
    expect((await page.request.get("/api/meta-costs/accounts")).status()).toBe(401);

    // #1458: moved from the now-stacked tariff preview; at 820 px the operator cost usage table stays wide and unstacked, guarding keyboard sideways-scroll coverage.
    const wideUsage = h.dialog.getByRole("region", { name: t("cost.tableCaption"), exact: true });
    await expect(wideUsage).toBeVisible();
    await wideUsage.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(wideUsage).not.toBeFocused();
    await page.keyboard.press("Tab");
    await expect(wideUsage).toBeFocused();
    await expect(wideUsage).toHaveCSS("outline-style", "solid");
    await expect(wideUsage).toHaveCSS("outline-width", "2px");
    const wideScroll = await wideUsage.evaluate((element) => ({
      left: element.scrollLeft,
      max: element.scrollWidth - element.clientWidth,
      rtl: getComputedStyle(element).direction === "rtl",
    }));
    expect(wideScroll.max, "the wide cost usage table overflows its scroll region at tablet-820").toBeGreaterThan(1);
    const scrollKey = wideScroll.rtl
      ? (wideScroll.left > -wideScroll.max + 1 ? "ArrowLeft" : "ArrowRight")
      : (wideScroll.left < wideScroll.max - 1 ? "ArrowRight" : "ArrowLeft");
    await page.keyboard.press(scrollKey);
    await expect.poll(() => wideUsage.evaluate((element) => element.scrollLeft)).not.toBe(wideScroll.left);

    const reassess = h.management.getByRole("group", { name: t("cost.manage.reassess"), exact: true });
    const pager = reassess.getByRole("navigation", { name: t("cost.manage.reassessPages"), exact: true });
    const submit = (count: number) => reassess.getByRole("button", {
      name: t("cost.manage.reassessSelected", { count: formatNumber(count, locale) }),
      exact: true,
    });
    await openReassess(h.management);
    await expect(submit(0)).toBeDisabled();
    await pager.getByRole("button", { name: t("cost.next"), exact: true }).click();
    await expect(pager.getByRole("button", { name: t("cost.next"), exact: true })).toBeDisabled();

    const last = reassess.getByRole("checkbox", {
      name: `${t("cost.manage.message", { count: formatNumber(101, locale) })} ·`,
    });
    await last.check();
    await expect(last).toBeChecked();
    expect(h.writes).toHaveLength(0);
    await submit(1).click();
    await expect.poll(() => h.writes.length).toBe(1);
    const [write] = h.writes;
    expect(write!.path).toBe(`${root()}/accounts/${account}/reassess`);
    expect(write!.body).toEqual({
      purpose: "UPSTREAM_REFERENCE",
      items: [{ deliveryId: h.rows[100]!.deliveryId, expectedHeadId: h.rows[100]!.id }],
    });
    await expect(last).not.toBeChecked();
    await expect(submit(0)).toBeDisabled();
    expect(await readStableLayout(page, () => page.evaluate(() =>
      document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    ))).toBe(true);
    expect(h.expected).toEqual([]);
    expect(h.errors).toEqual([]);
  },
);
