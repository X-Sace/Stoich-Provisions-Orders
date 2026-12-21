const STATUSES=['new','confirmed','processing','awaiting_payment','partially_paid','paid','ready_for_pickup','out_for_delivery','shipped','on_hold','completed','cancelled','refunded','payment_failed'];
const CONTACT=['WhatsApp','Text message','Phone call','Email'];
const FULFILL=['Guam store pickup','Pickup box (24/7)','Guam local delivery','Saipan delivery'];
const NEEDS_ADDRESS=['Guam local delivery','Saipan delivery'];
const DELIVERY_FEE_CENTS={'Guam local delivery':1000};
const feeOf=f=>DELIVERY_FEE_CENTS[f]||0;
const PAYMENT=['Card (invoice link)','Cash (in store)'];
const CASH_OK=['Guam store pickup'];
let schemaReady=null;
/* Adds the payment columns/table to existing databases once per Worker instance. */
function ensureSchema(env){if(!schemaReady)schemaReady=(async()=>{try{await env.DB.prepare("ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT ''").run();}catch(e){}await env.DB.prepare('CREATE TABLE IF NOT EXISTS email_log (id TEXT PRIMARY KEY, order_id TEXT NOT NULL DEFAULT \'\', kind TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL DEFAULT \'\', html TEXT NOT NULL DEFAULT \'\', ok INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)').run();await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_email_log_order ON email_log(order_id, created_at)').run();await env.DB.prepare('CREATE TABLE IF NOT EXISTS payment_links (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, url TEXT NOT NULL, amount_cents INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT \'\', sent_at TEXT NOT NULL)').run();await env.DB.prepare("CREATE TABLE IF NOT EXISTS discount_rules (id TEXT PRIMARY KEY, label TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'all', match_value TEXT NOT NULL DEFAULT '', percent REAL NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, starts_at TEXT NOT NULL DEFAULT '', ends_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)").run();await env.DB.prepare("CREATE TABLE IF NOT EXISTS merchants (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, company TEXT NOT NULL DEFAULT '', contact_name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL DEFAULT '', password_salt TEXT NOT NULL DEFAULT '', password_iterations INTEGER NOT NULL DEFAULT 120000, discount_percent REAL NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, last_login_at TEXT NOT NULL DEFAULT '')").run();await env.DB.prepare('CREATE TABLE IF NOT EXISTS merchant_sessions (token_hash TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL)').run();await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_merchant_sessions_m ON merchant_sessions(merchant_id)').run();await env.DB.prepare("CREATE TABLE IF NOT EXISTS merchant_rates (id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'vendor', match_value TEXT NOT NULL DEFAULT '', percent REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL)").run();await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_merchant_rates_m ON merchant_rates(merchant_id)').run();try{await env.DB.prepare('ALTER TABLE merchants ADD COLUMN bonus_percent REAL NOT NULL DEFAULT 0').run();}catch(e){}await env.DB.prepare("CREATE TABLE IF NOT EXISTS gift_cards (id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', initial_cents INTEGER NOT NULL DEFAULT 0, balance_cents INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'USD', purchaser_name TEXT NOT NULL DEFAULT '', purchaser_email TEXT NOT NULL DEFAULT '', purchaser_phone TEXT NOT NULL DEFAULT '', recipient_name TEXT NOT NULL DEFAULT '', recipient_email TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL DEFAULT 'swipesimple', swipe_reference TEXT NOT NULL DEFAULT '', swipe_last4 TEXT NOT NULL DEFAULT '', issued_by TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '')").run();await env.DB.prepare("CREATE TABLE IF NOT EXISTS gift_card_txns (id TEXT PRIMARY KEY, card_id TEXT NOT NULL, kind TEXT NOT NULL, amount_cents INTEGER NOT NULL DEFAULT 0, balance_after_cents INTEGER NOT NULL DEFAULT 0, order_id TEXT NOT NULL DEFAULT '', swipe_reference TEXT NOT NULL DEFAULT '', staff TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', client_txn_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)").run();await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_gc_txns_card ON gift_card_txns(card_id, created_at)').run();await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_gc_txns_client ON gift_card_txns(client_txn_id) WHERE client_txn_id<>\'\'').run();await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_gc_status ON gift_cards(status, created_at DESC)').run();try{await env.DB.prepare("ALTER TABLE gift_cards ADD COLUMN card_no TEXT NOT NULL DEFAULT ''").run();}catch(e){}for(const col of ["discount_cents INTEGER NOT NULL DEFAULT 0","gross_cents INTEGER NOT NULL DEFAULT 0","discount_json TEXT NOT NULL DEFAULT '[]'","merchant_id TEXT NOT NULL DEFAULT ''","merchant_company TEXT NOT NULL DEFAULT ''","rent_credit_cents INTEGER NOT NULL DEFAULT 0","rent_credit_note TEXT NOT NULL DEFAULT ''"]){try{await env.DB.prepare('ALTER TABLE orders ADD COLUMN '+col).run();}catch(e){}}})().catch(e=>{schemaReady=null;throw e;});return schemaReady;}
function validPayUrl(v){try{const u=new URL(v);return u.protocol==='https:'&&!!u.hostname&&v.length<=1000;}catch(e){return false;}}
const now=()=>new Date().toISOString();
const clean=(v,n=500)=>String(v??'').trim().slice(0,n);
const validEmail=v=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const cors={'access-control-allow-origin':'https://aqlx.shop','access-control-allow-methods':'GET, POST, PATCH, DELETE, OPTIONS','access-control-allow-headers':'content-type, authorization','cache-control':'no-store'};
function res(data,status=200){return Response.json(data,{status,headers:cors});}
function itemsOk(raw){if(!Array.isArray(raw)||!raw.length||raw.length>100)return null;const out=[];for(const x of raw){const quantity=Math.floor(Number(x.quantity)),unit_price_cents=Number(x.unit_price_cents);if(!clean(x.title,200)||!Number.isInteger(quantity)||quantity<1||quantity>999||!Number.isInteger(unit_price_cents)||unit_price_cents<0)return null;out.push({product_id:clean(x.product_id,80),variant_id:clean(x.variant_id,80),handle:clean(x.handle,255),title:clean(x.title,200),variant:clean(x.variant,200),sku:clean(x.sku,100),quantity,unit_price_cents,line_total_cents:quantity*unit_price_cents});}return out;}
/* Re-price every line from the live Shopify product JSON so the browser can't set its own prices.
   Blocks $0 items and products tagged detailers-only. If Shopify can't be reached, the line is kept
   with the browser price and the order is flagged for manual checking. */
async function verifyItems(env,items){
 const domain=clean(env.STORE_DOMAIN||'aqlx.shop',100),cache=new Map(),out=[];let unverified=0;
 for(const it of items){
  let product=null,missing=false;
  if(it.handle){
   if(!cache.has(it.handle))cache.set(it.handle,fetch(`https://${domain}/products/${encodeURIComponent(it.handle)}.js`,{headers:{accept:'application/json'},cf:{cacheTtl:60}}).then(async r=>r.ok?{p:await r.json()}:{missing:r.status===404}).catch(()=>({})));
   const got=await cache.get(it.handle);product=got.p||null;missing=!!got.missing;
  }
  if(missing)return{error:`"${it.title}" is no longer available. Please update your cart.`};
  if(!product){unverified++;out.push({...it,_meta:{verified:false}});continue;}
  const v=(product.variants||[]).find(x=>String(x.id)===String(it.variant_id));
  if(!v)return{error:`"${it.title}${it.variant?' — '+it.variant:''}" is no longer available. Please update your cart.`};
  const tags=(Array.isArray(product.tags)?product.tags:String(product.tags||'').split(',')).map(t=>String(t).trim().toLowerCase());
  if(tags.includes('detailers-only'))return{error:`"${it.title}" is for professional detailers only. Please request it through Get Supplied.`};
  const price=Math.round(Number(v.price));
  if(!Number.isInteger(price)||price<=0)return{error:`"${it.title}" doesn't have a price yet. Please message us for a quote.`};
  out.push({...it,title:clean(product.title||it.title,200),unit_price_cents:price,line_total_cents:price*it.quantity,_meta:{verified:true,vendor:String(product.vendor||''),product_type:String(product.type||product.product_type||''),tags,handle:it.handle}});
 }
 return{items:out,unverified};
}
async function authorized(req,env){return !!env.ADMIN_TOKEN&&safeEqual(req.headers.get('authorization')||'',`Bearer ${env.ADMIN_TOKEN}`);}
// Compares without stopping at the first wrong character, so response timing can't leak the token.
function safeEqual(a,b){const x=new TextEncoder().encode(String(a)),y=new TextEncoder().encode(String(b));let d=x.length^y.length;for(let i=0;i<Math.max(x.length,y.length);i++)d|=(x[i]||0)^(y[i]||0);return d===0;}
// Token guessing protection: 10 wrong tokens from one IP in 15 minutes locks that IP out for the rest of the window.
async function authLockedOut(env,ip){await env.DB.prepare('CREATE TABLE IF NOT EXISTS auth_failures (ip TEXT NOT NULL, ts INTEGER NOT NULL)').run();const r=await env.DB.prepare('SELECT COUNT(*) AS n FROM auth_failures WHERE ip=? AND ts>?').bind(ip,Math.floor(Date.now()/1000)-900).first();return Number(r?.n||0)>=10;}
async function recordAuthFailure(env,ip){const now=Math.floor(Date.now()/1000);await env.DB.prepare('INSERT INTO auth_failures(ip,ts) VALUES(?,?)').bind(ip,now).run();await env.DB.prepare('DELETE FROM auth_failures WHERE ts<?').bind(now-86400).run();}
// Every order email is saved to email_log (sent or not) so the order desk can show and preview it.
async function sendGmail(env,to,subject,body,html=null,meta=null){let ok=false;try{ok=await sendGmailRaw(env,to,subject,body,html);return ok;}finally{if(meta&&env.DB){try{await env.DB.prepare('INSERT INTO email_log(id,order_id,kind,to_addr,subject,body,html,ok,created_at) VALUES(?,?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),String(meta.orderId||''),String(meta.kind||'other'),String(to),String(subject),String(body||''),String(html||''),ok?1:0,new Date().toISOString()).run();}catch(e){console.error('Email log failed:',String(e));}}}}
async function shopRecipients(env){const r=await env.DB.prepare('SELECT email FROM notification_emails WHERE enabled=1 ORDER BY email').all();const list=(r.results||[]).map(x=>x.email).filter(validEmail);if(!list.length&&validEmail(env.INITIAL_NOTIFICATION_EMAIL))list.push(env.INITIAL_NOTIFICATION_EMAIL);return list;}
async function sendGmailRaw(env,to,subject,body,html=null){
 if(!env.GMAIL_CLIENT_ID||!env.GMAIL_CLIENT_SECRET||!env.GMAIL_REFRESH_TOKEN||!env.GMAIL_SENDER){console.log('Gmail notification skipped: OAuth settings not configured.');return false;}
 const tr=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:env.GMAIL_CLIENT_ID,client_secret:env.GMAIL_CLIENT_SECRET,refresh_token:env.GMAIL_REFRESH_TOKEN,grant_type:'refresh_token'})});
 const td=await tr.json();if(!tr.ok||!td.access_token){console.error('Gmail token refresh failed:',JSON.stringify(td));return false;}
 const encode=s=>btoa(unescape(encodeURIComponent(s))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
 const hdr=s=>String(s).replace(/[\r\n]/g,' ').replace(/[^\x20-\x7E]/g,'');
 let raw;
 if(html){const boundary='stoich_'+crypto.randomUUID().replace(/-/g,'');raw=[`To: ${hdr(to)}`,`From: ${hdr(env.GMAIL_SENDER)}`,`Subject: ${hdr(subject)}`,'MIME-Version: 1.0',`Content-Type: multipart/alternative; boundary="${boundary}"`,'',`--${boundary}`,'Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: 8bit','',body,`--${boundary}`,'Content-Type: text/html; charset=UTF-8','Content-Transfer-Encoding: 8bit','',html,`--${boundary}--`].join('\r\n');}
 else raw=[`To: ${hdr(to)}`,`From: ${hdr(env.GMAIL_SENDER)}`,`Subject: ${hdr(subject)}`,'MIME-Version: 1.0','Content-Type: text/plain; charset=UTF-8','',body].join('\r\n');
 const sr=await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send',{method:'POST',headers:{authorization:`Bearer ${td.access_token}`,'content-type':'application/json'},body:JSON.stringify({raw:encode(raw)})});
 if(!sr.ok){console.error('Gmail send failed:',await sr.text());return false;}return true;
}
// Copy to the shop's notification inbox when an order is paid (payment or refund recorded, or status set to Paid).
async function sendShopPaidCopy(env,order,info){const to=await shopRecipients(env);if(!to.length)return;const money=c=>`$${(Number(c||0)/100).toFixed(2)}`;const items=(()=>{try{return JSON.parse(order.items_json||'[]')}catch{return []}})();
 const title=info.kind==='refund'?'Refund recorded':info.status==='paid'?'Order paid':'Payment received';
 const intro=info.kind==='refund'?`A refund of ${money(info.amount)} was recorded for ${order.customer_name}'s order #${order.order_number}.`:info.kind==='status'?`Order #${order.order_number} from ${order.customer_name} was marked Paid.`:`${order.customer_name} paid ${money(info.amount)} for order #${order.order_number}.${info.status==='paid'?' The order is now paid in full.':''}`;
 const details=info.details||[['Customer',order.customer_name],['Email',order.email],['Phone',order.phone],['Fulfillment',order.fulfillment_method],['Payment method',order.payment_method||'—'],['Items',items.map(i=>`${Number(i.quantity)||0} × ${i.title||'Item'}${i.variant?' — '+i.variant:''}`).join('; ')||'—'],['Subtotal',`${money(order.subtotal_cents)} ${order.currency||'USD'}`]];
 const allDetails=[['Customer',order.customer_name],['Phone',order.phone||'—'],...details.filter(([k])=>k!=='Customer')];
 const body=`${title} — Stoich Provisions\n\n${intro}\n\n${allDetails.map(([k,v])=>`${k}: ${v}`).join('\n')}`;
 const html=brandedEmail(title,intro,order.order_number,allDetails,'Shop copy for your records. Open the order desk to see the full order and payment history.');
 for(const addr of to)await sendGmail(env,addr,`${title}: Stoich order #${order.order_number} — ${order.customer_name}`,body,html,{orderId:order.id,kind:'paid_shop'});}
function escHtml(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function brandedEmail(title,intro,orderNo,details,foot='Our team will contact you to confirm availability, delivery or shipping costs, and payment arrangements.',cta=null){
 const rows=details.map(([k,v])=>`<tr><td style="padding:10px 0;color:#666;border-bottom:1px solid #eee">${escHtml(k)}</td><td style="padding:10px 0;text-align:right;font-weight:600;border-bottom:1px solid #eee">${escHtml(v)}</td></tr>`).join('');
 return `<!doctype html><html><body style="margin:0;background:#f3f3f1;font-family:Arial,sans-serif;color:#171717"><div style="max-width:620px;margin:24px auto;background:#fff;border:1px solid #e5e5e5"><div style="background:#111;padding:28px 30px;color:#fff"><div style="font-size:26px;font-weight:800;letter-spacing:1px">stoich.</div><div style="font-size:10px;letter-spacing:3px;color:#c8c8c8;margin-top:5px">PROVISIONS · GUAM</div></div><div style="padding:30px"><div style="font-size:11px;letter-spacing:2px;color:#777;text-transform:uppercase">ORDER REQUEST #${escHtml(orderNo)}</div><h1 style="font-size:25px;margin:10px 0 12px">${escHtml(title)}</h1><p style="font-size:15px;line-height:1.7;color:#444">${escHtml(intro)}</p>${cta?`<div style="margin:24px 0 6px"><a href="${escHtml(cta.url)}" style="display:inline-block;background:#E32402;color:#fff;text-decoration:none;font-weight:700;font-size:16px;padding:14px 26px;border-radius:999px">${escHtml(cta.label)}</a></div><p style="font-size:12px;color:#777;margin:6px 0 0;word-break:break-all">Or copy this link: ${escHtml(cta.url)}</p>`:''}<table style="width:100%;border-collapse:collapse;margin:22px 0">${rows}</table><div style="background:#f5f5f3;padding:16px;border-radius:8px;font-size:13px;line-height:1.7">${escHtml(foot)}</div><p style="font-size:12px;line-height:1.6;color:#777;margin-top:24px">This email is for an order request and is not proof of payment or guaranteed stock availability.</p></div><div style="background:#111;color:#bbb;padding:18px 30px;font-size:11px">Stoich Provisions · Guam · Thank you for your interest.</div></div></body></html>`;
}
async function notifyOrder(env,o){try{const discCents=Number(o.discount_cents||0);const discLabel=(()=>{try{return ((JSON.parse(o.discount_json||'[]'))||[]).map(a=>`${a.label} (${a.percent}%)`).join(', ');}catch(e){return '';}})();const discRows=discCents?[['Items total',`$${(Number(o.gross_cents||0)/100).toFixed(2)}`],['Discount',`-$${(discCents/100).toFixed(2)}${discLabel?' · '+discLabel:''}`]]:[];const tradeRows=o.merchant_company?[['Merchant account',o.merchant_company]]:[];const r=await env.DB.prepare('SELECT email FROM notification_emails WHERE enabled=1 ORDER BY email').all();const recipients=(r.results||[]).map(x=>x.email).filter(validEmail);if(!recipients.length&&validEmail(env.INITIAL_NOTIFICATION_EMAIL))recipients.push(env.INITIAL_NOTIFICATION_EMAIL);const parsed=JSON.parse(o.items_json||'[]');const items=parsed.map(i=>`- ${i.title}${i.variant?` (${i.variant})`:''} x${i.quantity} — $${(i.line_total_cents/100).toFixed(2)}`).join('\n');const intro=`A new order request has been submitted by ${o.customer_name}. Please verify stock and coordinate payment and fulfillment.`;const details=[['Customer',o.customer_name],['Email',o.email],['Phone',o.phone],['Preferred contact',o.contact_preference],['Fulfillment',o.fulfillment_method],['Payment',o.payment_method||'Not chosen'],['Address / island',o.address||'Not provided'],['Items',parsed.map(i=>`${i.quantity} × ${i.title}${i.variant?' — '+i.variant:''}`).join('; ')],...tradeRows,...discRows,['Estimated subtotal',`$${(o.subtotal_cents/100).toFixed(2)} ${o.currency}`],...(feeOf(o.fulfillment_method)?[['Delivery fee',`$${(feeOf(o.fulfillment_method)/100).toFixed(2)}`],['Estimated total',`$${((o.subtotal_cents+feeOf(o.fulfillment_method))/100).toFixed(2)} ${o.currency}`]]:[]),['Customer notes',o.customer_notes||'None'],['Status','New — awaiting review']];const body=`New Stoich Provisions order request #${o.order_number}\n\n${intro}\n\n${details.map(([k,v])=>`${k}: ${v}`).join('\n')}\n\n${items}\n\nThis is an order request, not a paid order.`;const html=brandedEmail('New order request',intro,o.order_number,details,'Admin action: review the request, confirm stock, and contact the customer to arrange payment and delivery/pickup.');for(const to of recipients)await sendGmail(env,to,`New Stoich Provisions order #${o.order_number}`,body,html,{orderId:o.id,kind:'new_order_shop'});if(validEmail(o.email)){const cb=`Thank you for submitting order request #${o.order_number}. We have received your request, but it is not confirmed or paid yet.`;const payNext=o.payment_method==='Cash (in store)'?'Pay with cash when you pick up your order in Harmon.':o.payment_method==='Card (invoice link)'?'Once we confirm your total, we will send you a secure card payment link.':'Please wait for our team to confirm product availability, shipping/delivery costs, and payment arrangements.';const ch=brandedEmail('We received your request',cb,o.order_number,[['Order number',`#${o.order_number}`],['Fulfillment',o.fulfillment_method],['Payment',o.payment_method||'To be arranged'],...tradeRows,...discRows,['Estimated subtotal',`$${(o.subtotal_cents/100).toFixed(2)} ${o.currency}`],...(feeOf(o.fulfillment_method)?[['Delivery fee',`$${(feeOf(o.fulfillment_method)/100).toFixed(2)}`],['Estimated total',`$${((o.subtotal_cents+feeOf(o.fulfillment_method))/100).toFixed(2)} ${o.currency}`]]:[]),['Current status','Request received']], payNext);await sendGmail(env,o.email,`We received your Stoich Provisions request #${o.order_number}`,cb+'\n\n'+details.map(([k,v])=>`${k}: ${v}`).join('\n'),ch,{orderId:o.id,kind:'order_received'});}}catch(e){console.error('Order notification error:',String(e));}}
/* ---------- sale pricing ----------
   Discount rules live in the discount_rules table and are edited from the order desk.
   A rule matches a cart line on the product data Shopify returned: its vendor, its product
   type, one of its tags, or its handle; scope 'all' matches the whole catalog. */
const SCOPES=['all','vendor','product_type','tag','handle'];
const pctOk=v=>Number.isFinite(v)&&v>0&&v<=90;
const normStr=s=>String(s??'').trim().toLowerCase();
/* Matched against the live catalogue: polisher types read 'Rupes Polishers', 'Hi-Buff Polishers'
   and 'RBL Polishers', coatings sit under 'Ceramic & Paint Protection' and 'Ceramic Coating', and the
   P&S vendor is 'P&S Detail Products' - so these rely on the partial match above. */
const BLACK_FRIDAY=[
 {label:'Black Friday · 30% off polishers',scope:'product_type',match_value:'polishers',percent:30},
 {label:'Black Friday · 20% off P&S',scope:'vendor',match_value:'P&S',percent:20},
 {label:'Black Friday · 10% off Koch-Chemie',scope:'vendor',match_value:'Koch-Chemie',percent:10},
 {label:'Black Friday · 10% off ceramic coatings',scope:'product_type',match_value:'Ceramic',percent:10}
];
// A rule counts only while it is switched on and today sits inside its (optional) date window.
function ruleLive(r,at){if(!Number(r.active))return false;const t=at||now();if(r.starts_at&&t<r.starts_at)return false;if(r.ends_at&&t>r.ends_at)return false;return true;}
/* Vendor and product type match on the whole value or as a word inside it, so "P&S" also catches
   "P&S Detail Products". Tags and handles must match exactly. */
function ruleMatches(r,meta){const scope=normStr(r.scope),val=normStr(r.match_value);if(scope==='all')return true;if(!val)return false;if(scope==='tag')return (meta.tags||[]).some(t=>normStr(t)===val);if(scope==='handle')return normStr(meta.handle)===val;const field=normStr(scope==='vendor'?meta.vendor:meta.product_type);return !!field&&(field===val||field.includes(val));}
async function loadRules(env){const r=await env.DB.prepare('SELECT * FROM discount_rules ORDER BY percent DESC, label').all();return r.results||[];}
/* How specific a rate is. A rate for one product beats one for a tag, which beats a product type,
   which beats a brand, which beats the account's catch-all rate. That is what lets a merchant whose
   account is "10% on everything" still be set to nothing on Gtechniq: the brand rate wins, even at 0. */
const SCOPE_RANK={handle:4,tag:3,product_type:2,vendor:1,all:0};
/* The merchant price for one line: the most specific rate on the account, then the account's extra
   percentage compounded on top of it (20% then 5% on top is 24%, not 25%). */
function merchantPercentFor(merchant,rates,meta){
 if(!merchant)return{percent:0,rate:null};
 let best=null;
 for(const r of rates||[]){
  if(!ruleMatches(r,meta))continue;
  const rank=SCOPE_RANK[normStr(r.scope)]??0;
  if(!best||rank>best.rank||(rank===best.rank&&Number(r.percent)>Number(best.percent)))best={...r,rank};
 }
 const base=best?Number(best.percent):Number(merchant.discount_percent)||0;
 const bonus=Number(merchant.bonus_percent)||0;
 if(base<=0&&bonus<=0)return{percent:0,rate:best};
 const combined=(1-(1-base/100)*(1-bonus/100))*100;
 return{percent:Math.round(combined*1000)/1000,rate:best,base,bonus};
}
/* Gives every line its single best discount. Sale rules and merchant pricing never stack: the line
   gets whichever is larger. Lines Shopify could not confirm are left at full price so a failed
   lookup can never hand out an unintended discount. */
function priceCart(items,rules,merchant,at,rates){
 const live=rules.filter(r=>ruleLive(r,at));
 const lines=[],applied=new Map();let gross=0,discount=0;
 for(const it of items){
  const meta=it._meta||{};gross+=it.line_total_cents;
  let best=null;
  if(meta.verified!==false){
   for(const r of live)if(ruleMatches(r,meta)&&(!best||Number(r.percent)>Number(best.percent)))best=r;
   const mp=merchantPercentFor(merchant,rates,meta);
   if(mp.percent>0&&(!best||mp.percent>Number(best.percent))){
    const who=merchant.company||merchant.username;
    const what=mp.rate&&normStr(mp.rate.scope)!=='all'?` · ${mp.rate.match_value}`:'';
    best={id:'merchant:'+(mp.rate?mp.rate.id:'base'),label:`${who} price${what}`,percent:mp.percent};
   }
  }
  const pct=best?Number(best.percent):0,off=pct?Math.round(it.line_total_cents*pct/100):0;
  if(off>0){discount+=off;const cur=applied.get(best.id)||{id:best.id,label:best.label,percent:pct,cents:0};cur.cents+=off;applied.set(best.id,cur);}
  lines.push({...it,discount_percent:pct,discount_cents:off,discount_label:pct?best.label:'',final_line_cents:it.line_total_cents-off});
 }
 return{lines,gross_cents:gross,discount_cents:discount,subtotal_cents:gross-discount,applied:[...applied.values()].sort((a,b)=>b.cents-a.cents)};
}
const loadRates=async(env,merchant)=>merchant?((await env.DB.prepare('SELECT * FROM merchant_rates WHERE merchant_id=?').bind(merchant.id).all()).results||[]):[];
// Rates may be 0 (meaning "nothing off this brand"), which pctOk deliberately rejects for sale rules.
const ratePctOk=v=>Number.isFinite(v)&&v>=0&&v<=90;
const stripMeta=lines=>lines.map(({_meta,...rest})=>rest);
/* A plain date from the admin form means that whole day in Guam (UTC+10, no daylight saving),
   not in UTC, so a sale set to end on the 30th really does end as the 30th ends in the store. */
const SHOP_UTC_OFFSET='+10:00';
const dayBound=(v,time)=>{const t=clean(v,40);if(!t)return '';if(/^\d{4}-\d{2}-\d{2}$/.test(t))return new Date(t+'T'+time+SHOP_UTC_OFFSET).toISOString();const d=Date.parse(t);return isNaN(d)?'':new Date(d).toISOString();};
const normStart=v=>dayBound(v,'00:00:00.000');
const normEnd=v=>dayBound(v,'23:59:59.999');

/* ---------- merchant accounts ----------
   Passwords are stored as PBKDF2-SHA256 hashes with a per-account salt. Session tokens are stored
   only as a SHA-256 hash, so a copy of the database cannot be used to sign in as a merchant. */
const USERNAME_RE=/^[a-z0-9][a-z0-9._-]{2,39}$/;
const hex=b=>[...b].map(x=>x.toString(16).padStart(2,'0')).join('');
const randomHex=n=>hex(crypto.getRandomValues(new Uint8Array(n)));
function hexBytes(h){const t=String(h),out=new Uint8Array(Math.floor(t.length/2));for(let i=0;i<out.length;i++)out[i]=parseInt(t.slice(i*2,i*2+2),16);return out;}
async function pbkdf2(password,salt,iterations){const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(String(password)),'PBKDF2',false,['deriveBits']);const bits=await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:hexBytes(salt),iterations:Number(iterations)||120000},key,256);return hex(new Uint8Array(bits));}
const HASH_ROUNDS=25000;
async function hashPassword(password){const salt=randomHex(16),iterations=HASH_ROUNDS;return{salt,iterations,hash:await pbkdf2(password,salt,iterations)};}
async function checkPassword(password,row){if(!row||!row.password_hash||!row.password_salt)return false;return safeEqual(await pbkdf2(password,row.password_salt,row.password_iterations),row.password_hash);}
async function sha256Hex(v){return hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(String(v)))));}
async function merchantFromToken(env,token){const t=clean(token,200);if(!t)return null;try{const row=await env.DB.prepare('SELECT m.* FROM merchant_sessions s JOIN merchants m ON m.id=s.merchant_id WHERE s.token_hash=? AND s.expires_at>?').bind(await sha256Hex(t),now()).first();return row&&Number(row.active)?row:null;}catch(e){return null;}}
const merchantPublic=m=>m?{id:m.id,username:m.username,company:m.company,contact_name:m.contact_name,discount_percent:Number(m.discount_percent)||0,bonus_percent:Number(m.bonus_percent)||0}:null;
const merchantRow=m=>({id:m.id,username:m.username,company:m.company,contact_name:m.contact_name,email:m.email,phone:m.phone,discount_percent:Number(m.discount_percent)||0,bonus_percent:Number(m.bonus_percent)||0,active:Number(m.active)?1:0,notes:m.notes,created_at:m.created_at,last_login_at:m.last_login_at});


/* ---------- gift cards ----------
   SwipeSimple takes the money; this table is the balance. SwipeSimple is a closed platform with no
   public API, so nothing here talks to it: staff paste the SwipeSimple transaction reference when a
   card is sold and again when one is spent, which is what ties a balance back to a real sale.
   Codes avoid 0/O/1/I so they can be read off a printed card over the phone without confusion. */
const GC_ALPHA='23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const GC_STATUSES=['active','redeemed','void','expired'];
const GC_CHANNELS=['swipesimple','cash','shopify','comp','other'];
/* Accepts what someone actually types: lower case, no dashes, spaces, stray punctuation. */
/* The card's printed No. is the identifier. Whatever is written on it is kept for display, but it
   is matched on digits and letters only, ignoring leading zeros, so a card marked 007 is found by
   someone typing 7 or #007. Codes from the first version (STP-XXXX-XXXX) still resolve. */
function gcNormCode(v){const t=String(v??'').toUpperCase().replace(/[^A-Z0-9]/g,'');if(!t)return '';if(/^STP[2-9A-HJ-NP-Z]{8}$/.test(t))return `STP-${t.slice(3,7)}-${t.slice(7)}`;const n=t.replace(/^0+(?=.)/,'');return n.length<=24?n:'';}
const gcExpired=(c,at)=>!!c.expires_at&&(at||now())>c.expires_at;
/* What the card is right now, without writing to it: a card past its date reads as expired even if
   the stored row still says active. */
function gcState(c,at){if(!c)return 'missing';if(c.status==='void')return 'void';if(gcExpired(c,at))return 'expired';if(Number(c.balance_cents)<=0)return 'redeemed';return c.status==='active'?'active':c.status;}
const gcMoney=c=>`$${(Number(c||0)/100).toFixed(2)}`;
const gcRow=c=>({code:c.code,card_no:c.card_no||c.code,status:gcState(c),initial_cents:Number(c.initial_cents||0),balance_cents:Number(c.balance_cents||0),currency:c.currency||'USD',purchaser_name:c.purchaser_name,purchaser_email:c.purchaser_email,purchaser_phone:c.purchaser_phone,recipient_name:c.recipient_name,recipient_email:c.recipient_email,message:c.message,channel:c.channel,swipe_reference:c.swipe_reference,swipe_last4:c.swipe_last4,issued_by:c.issued_by,expires_at:c.expires_at,notes:c.notes,created_at:c.created_at,updated_at:c.updated_at});
/* The customer-facing view. Deliberately thin: a balance check should never hand out the buyer's
   details to whoever has the code. */
const gcPublic=c=>({code:c.code,card_no:c.card_no||c.code,status:gcState(c),balance_cents:Number(c.balance_cents||0),currency:c.currency||'USD',expires_at:c.expires_at||'',recipient_name:String(c.recipient_name||'').split(' ')[0]||''});
/* CSV for the spreadsheet. Numbers go out bare so they add up; text is quoted, and anything a
   spreadsheet would run as a formula is prefixed with an apostrophe, since names and notes are
   typed by customers and staff. A leading minus on a real number is left alone. */
const csvCell=v=>{if(typeof v==='number'&&Number.isFinite(v))return String(v);let t=String(v??'');if(/^[=+@\t\r]/.test(t)||/^-(?![\d.])/.test(t))t="'"+t;return '"'+t.replace(/"/g,'""')+'"';};
const csvRow=a=>a.map(csvCell).join(',');
const csvMoney=c=>Number(((Number(c)||0)/100).toFixed(2));
/* \uFEFF so Excel reads it as UTF-8 rather than mangling accented names. */
const csvResponse=(rows,filename)=>new Response('\uFEFF'+rows.map(csvRow).join('\r\n')+'\r\n',{status:200,headers:{...cors,'content-type':'text/csv; charset=utf-8','content-disposition':`attachment; filename="${filename}"`}});
const gcFind=(env,code)=>env.DB.prepare('SELECT * FROM gift_cards WHERE code=?').bind(code).first();
async function gcLogTxn(env,card,kind,amount,balanceAfter,extra={}){const id=crypto.randomUUID();await env.DB.prepare('INSERT INTO gift_card_txns(id,card_id,kind,amount_cents,balance_after_cents,order_id,swipe_reference,staff,notes,client_txn_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').bind(id,card.id,kind,amount,balanceAfter,clean(extra.order_id,80),clean(extra.swipe_reference,120),clean(extra.staff,80),clean(extra.notes,1000),clean(extra.client_txn_id,80),now()).run();return id;}
async function gcSendIssued(env,card){
 const to=validEmail(card.recipient_email)?card.recipient_email:(validEmail(card.purchaser_email)?card.purchaser_email:'');
 if(!to)return false;
 const forThem=validEmail(card.recipient_email)&&card.recipient_email===to;
 const who=clean(card.recipient_name,80)||'there';
 const intro=forThem?`${clean(card.purchaser_name,80)||'Someone'} has sent you a ${gcMoney(card.initial_cents)} Stoich Provisions gift certificate. Bring the code below to the counter, or quote it when you order.`:`Here is the gift certificate you bought. Pass the code below on to whoever it is for.`;
 const details=[['Card No.',card.card_no||card.code],['Value',`${gcMoney(card.initial_cents)} ${card.currency||'USD'}`],...(card.message?[['Message',card.message]]:[]),['Where to use it','220 East Harmon Industrial, Unit C7, Tamuning, or on any Stoich Provisions order'],['Expires',card.expires_at?card.expires_at.slice(0,10):'No expiry']];
 const body=`Hi ${who},\n\n${intro}\n\n${details.map(([k,v])=>`${k}: ${v}`).join('\n')}\n\nThe balance can be spent in parts; whatever is left stays on the code.\n\nStoich Provisions`;
 const html=brandedEmail('Your gift certificate',intro,card.code,details,'The balance can be spent in parts — whatever is left stays on the code. Keep this email; the code is what we look up at the counter.');
 return sendGmail(env,to,`Your Stoich Provisions gift certificate — ${gcMoney(card.initial_cents)}`,body,html,{orderId:'',kind:'gift_card_issued'});
}
export default {async fetch(req,env,ctx){const u=new URL(req.url),p=u.pathname.replace(/\/$/,'')||'/';if(req.method==='OPTIONS')return new Response(null,{status:204,headers:cors});if(p==='/api/health')return res({ok:true,service:'stoich-provisions-orders'});
/* Public balance check. No card details, no buyer details - just what is left on the code.
   Wrong codes are rate limited per IP so the code space can't be walked. */
if(p.startsWith('/api/gift-cards/')&&req.method==='GET'){await ensureSchema(env);const ip=req.headers.get('CF-Connecting-IP')||'unknown';if(await authLockedOut(env,'gc:'+ip))return res({error:'Too many lookups. Wait 15 minutes and try again.'},429);const code=gcNormCode(decodeURIComponent(p.slice('/api/gift-cards/'.length)));if(!code){await recordAuthFailure(env,'gc:'+ip);return res({error:'That is not a Stoich gift certificate code.'},400);}const card=await gcFind(env,code);if(!card){await recordAuthFailure(env,'gc:'+ip);return res({error:'No gift certificate with that code.'},404);}return res({card:gcPublic(card)});}

/* The checkout page asks for a quote instead of pricing the cart itself, so what the customer
   sees is exactly what the order is written with. */
if(p==='/api/sale'&&req.method==='GET'){await ensureSchema(env);const rules=(await loadRules(env)).filter(r=>ruleLive(r));return res({sale_on:rules.length>0,rules:rules.map(r=>({label:r.label,scope:r.scope,match_value:r.match_value,percent:Number(r.percent)}))});}
if(p==='/api/quote'&&req.method==='POST'){await ensureSchema(env);let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const raw=itemsOk(b.items);if(!raw)return res({error:'Cart is empty or contains invalid items.'},400);const checked=await verifyItems(env,raw);if(checked.error)return res({error:checked.error},409);const merchant=await merchantFromToken(env,b.merchant_token);const quote=priceCart(checked.items,await loadRules(env),merchant,undefined,await loadRates(env,merchant));return res({items:stripMeta(quote.lines),gross_cents:quote.gross_cents,discount_cents:quote.discount_cents,subtotal_cents:quote.subtotal_cents,applied:quote.applied,unverified:checked.unverified,merchant:merchantPublic(merchant)});}
if(p==='/api/merchant/login'&&req.method==='POST'){await ensureSchema(env);const ip=req.headers.get('CF-Connecting-IP')||'unknown';if(await authLockedOut(env,'m:'+ip))return res({error:'Too many sign-in attempts. Wait 15 minutes and try again.'},429);let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const username=clean(b.username,40).toLowerCase(),password=String(b.password??'');if(!username||!password)return res({error:'Enter your username and password.'},400);const row=await env.DB.prepare('SELECT * FROM merchants WHERE username=?').bind(username).first();let ok=false;try{ok=await checkPassword(password,row);}catch(e){console.error('Password check failed:',String(e));return res({error:'Could not check that password right now. Please try again.'},500);}if(!row||!ok||!Number(row.active)){await recordAuthFailure(env,'m:'+ip);return res({error:'Those details do not match an active merchant account.'},401);}const token=randomHex(32),ts=now(),expires=new Date(Date.now()+30*86400000).toISOString();await env.DB.prepare('INSERT INTO merchant_sessions(token_hash,merchant_id,created_at,expires_at) VALUES(?,?,?,?)').bind(await sha256Hex(token),row.id,ts,expires).run();await env.DB.prepare('UPDATE merchants SET last_login_at=? WHERE id=?').bind(ts,row.id).run();await env.DB.prepare('DELETE FROM merchant_sessions WHERE expires_at<?').bind(ts).run();return res({ok:true,token,expires_at:expires,merchant:merchantPublic(row)});}
if(p==='/api/merchant/me'&&req.method==='GET'){await ensureSchema(env);const m=await merchantFromToken(env,(req.headers.get('authorization')||'').replace(/^Bearer\s+/i,''));return m?res({merchant:merchantPublic(m)}):res({merchant:null},401);}
if(p==='/api/merchant/logout'&&req.method==='POST'){await ensureSchema(env);const t=clean((req.headers.get('authorization')||'').replace(/^Bearer\s+/i,''),200);if(t)await env.DB.prepare('DELETE FROM merchant_sessions WHERE token_hash=?').bind(await sha256Hex(t)).run();return res({ok:true});}
if(p==='/api/orders'&&req.method==='POST'){await ensureSchema(env);let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const c=b.customer||{},name=clean(c.name,150),email=clean(c.email,254).toLowerCase(),phone=clean(c.phone,60),contact=clean(c.contact_preference,40),fulfillment=clean(b.fulfillment_method,60),address=clean(b.address,500),payment=clean(b.payment_method,40),rawItems=itemsOk(b.items);if(name.length<2||!validEmail(email)||phone.length<5)return res({error:'Enter your name, a valid email, and phone number.'},400);if(!CONTACT.includes(contact)||!FULFILL.includes(fulfillment))return res({error:'Choose a valid contact method and fulfillment method.'},400);if(!PAYMENT.includes(payment))return res({error:'Choose how you would like to pay.'},400);if(payment==='Cash (in store)'&&!CASH_OK.includes(fulfillment))return res({error:'Cash is only available for store pickup. Choose card instead, or switch to store pickup.'},400);if(!rawItems)return res({error:'Cart is empty or contains invalid items.'},400);if(NEEDS_ADDRESS.includes(fulfillment)&&address.length<5)return res({error:'Enter a delivery address or island.'},400);const checked=await verifyItems(env,rawItems);if(checked.error)return res({error:checked.error},409);const merchant=await merchantFromToken(env,b.merchant_token);const quote=priceCart(checked.items,await loadRules(env),merchant,undefined,await loadRates(env,merchant));const items=stripMeta(quote.lines),discountJson=JSON.stringify(quote.applied);const internalNote=[checked.unverified?`Check prices: ${checked.unverified} item(s) could not be verified against Shopify when submitted.`:'',quote.discount_cents?`Discount applied: ${quote.applied.map(a=>`${a.label} — ${a.percent}% (-$${(a.cents/100).toFixed(2)})`).join('; ')}.`:'',merchant?`Merchant account: ${merchant.company||merchant.username} (${merchant.username}).`:''].filter(Boolean).join('\n');const subtotal=quote.subtotal_cents,last=await env.DB.prepare('SELECT COALESCE(MAX(order_number),1000) n FROM orders').first(),num=Number(last.n)+1,id=crypto.randomUUID(),ts=now();await env.DB.prepare('INSERT OR IGNORE INTO notification_emails(email,enabled,created_at) VALUES(?,1,?)').bind(env.INITIAL_NOTIFICATION_EMAIL||'jpcalma09@gmail.com',ts).run();await env.DB.prepare('INSERT INTO orders(id,order_number,created_at,updated_at,status,customer_name,email,phone,contact_preference,fulfillment_method,payment_method,address,customer_notes,internal_notes,currency,subtotal_cents,items_json,shopify_cart_id,gross_cents,discount_cents,discount_json,merchant_id,merchant_company) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,num,ts,ts,'new',name,email,phone,contact,fulfillment,payment,address,clean(b.customer_notes,2000),internalNote,clean(b.currency||'USD',5),subtotal,JSON.stringify(items),clean(b.cart_id,200),quote.gross_cents,quote.discount_cents,discountJson,merchant?merchant.id:'',merchant?clean(merchant.company||merchant.username,150):'').run();ctx.waitUntil(notifyOrder(env,{id,order_number:num,customer_name:name,email,phone,contact_preference:contact,fulfillment_method:fulfillment,payment_method:payment,address,customer_notes:clean(b.customer_notes,2000),currency:clean(b.currency||'USD',5),subtotal_cents:subtotal,items_json:JSON.stringify(items),gross_cents:quote.gross_cents,discount_cents:quote.discount_cents,discount_json:discountJson,merchant_company:merchant?clean(merchant.company||merchant.username,150):''}));return res({ok:true,order_number:num,gross_cents:quote.gross_cents,discount_cents:quote.discount_cents,subtotal_cents:subtotal,applied:quote.applied,message:'Request received. Our team will contact you to confirm availability, delivery/shipping, and payment arrangements.'},201);}
if(p.startsWith('/api/admin/')){const ip=req.headers.get('CF-Connecting-IP')||'unknown';if(env.ADMIN_TOKEN&&await authLockedOut(env,ip))return res({error:'Too many wrong tokens. Wait 15 minutes and try again.'},429);if(!await authorized(req,env)){if(env.ADMIN_TOKEN)await recordAuthFailure(env,ip);return res({error:'Unauthorized. Enter the admin token.'},401);}await ensureSchema(env);await env.DB.prepare('CREATE TABLE IF NOT EXISTS order_payments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, kind TEXT NOT NULL, amount_cents INTEGER NOT NULL, method TEXT NOT NULL DEFAULT \'\', reference TEXT NOT NULL DEFAULT \'\', notes TEXT NOT NULL DEFAULT \'\', created_at TEXT NOT NULL)').run();await env.DB.prepare('CREATE TABLE IF NOT EXISTS pickup_box_codes (order_id TEXT PRIMARY KEY, code TEXT NOT NULL, loaded_at TEXT NOT NULL)').run();if(p==='/api/admin/orders'&&req.method==='GET'){const status=clean(u.searchParams.get('status'),40),q=clean(u.searchParams.get('q'),100);let sql='SELECT orders.*,(SELECT code FROM pickup_box_codes b WHERE b.order_id=orders.id) AS box_code,(SELECT loaded_at FROM pickup_box_codes b WHERE b.order_id=orders.id) AS box_loaded_at,(SELECT url FROM payment_links l WHERE l.order_id=orders.id ORDER BY sent_at DESC LIMIT 1) AS pay_link,(SELECT amount_cents FROM payment_links l WHERE l.order_id=orders.id ORDER BY sent_at DESC LIMIT 1) AS pay_link_cents,(SELECT sent_at FROM payment_links l WHERE l.order_id=orders.id ORDER BY sent_at DESC LIMIT 1) AS pay_link_sent_at FROM orders',w=[],a=[];if(status&&STATUSES.includes(status)){w.push('status=?');a.push(status)}if(q){w.push('(CAST(order_number AS TEXT) LIKE ? OR customer_name LIKE ? OR email LIKE ? OR phone LIKE ?)');a.push(...Array(4).fill(`%${q}%`))}if(w.length)sql+=' WHERE '+w.join(' AND ');sql+=' ORDER BY created_at DESC LIMIT 250';const r=await env.DB.prepare(sql).bind(...a).all();return res({orders:(r.results||[]).map(o=>({...o,items:JSON.parse(o.items_json||'[]')})),statuses:STATUSES});}const bx=p.match(/^\/api\/admin\/orders\/([^/]+)\/pickup-box$/);if(bx&&req.method==='POST'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const code=clean(b.code,20).replace(/\s/g,'');if(!/^\d{4,10}$/.test(code))return res({error:'Enter the box code (4–10 digits).'},400);const order=await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(bx[1]).first();if(!order)return res({error:'Order not found.'},404);const ts=now();await env.DB.prepare('INSERT INTO pickup_box_codes(order_id,code,loaded_at) VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET code=excluded.code,loaded_at=excluded.loaded_at').bind(order.id,code,ts).run();const note=`${order.internal_notes?order.internal_notes+'\n':''}[${ts.slice(0,16).replace('T',' ')}] Loaded in pickup box. Code ${code}.`;await env.DB.prepare('UPDATE orders SET status=?,internal_notes=?,updated_at=? WHERE id=?').bind('ready_for_pickup',clean(note,5000),ts,order.id).run();let queued=false;if(validEmail(order.email)){queued=true;const where=clean(env.PICKUP_BOX_LOCATION||'the Stoich Provisions pickup box',300);const intro=`Your order #${order.order_number} is in ${where} and ready to collect. Use the code below on the box keypad.`;const details=[['Order number',`#${order.order_number}`],['Pickup box code',code],['Where',where],['How',clean(env.PICKUP_BOX_STEPS||'Enter the code on the keypad, take your order, and close the lid firmly.',500)],['Balance',`$${(Number(order.subtotal_cents||0)/100).toFixed(2)} ${order.currency||'USD'} (estimated — see your payment arrangement)`]];const body=`Hi ${order.customer_name||'there'},\n\n${intro}\n\n${details.map(([k,v])=>`${k}: ${v}`).join('\n')}\n\nPlease don't share this code. Reply to this email if you have any trouble at the box.\n\nStoich Provisions`;const html=brandedEmail('Ready in the pickup box',intro,order.order_number,details,"Please don't share this code. If you have any trouble at the box, reply to this email or message us.");ctx.waitUntil((async()=>{try{const ok=await sendGmail(env,order.email,`Your Stoich Provisions order #${order.order_number} is ready — pickup box code inside`,body,html,{orderId:order.id,kind:'pickup_box'});if(!ok)console.error('Pickup box email not sent for order',order.order_number);}catch(e){console.error('Pickup box email error:',String(e));}})());}return res({ok:true,code,status:'ready_for_pickup',loaded_at:ts,email_queued:queued});}
const em=p.match(/^\/api\/admin\/orders\/([^/]+)\/emails$/);if(em&&req.method==='GET'){const r=await env.DB.prepare('SELECT id,kind,to_addr,subject,ok,created_at FROM email_log WHERE order_id=? ORDER BY created_at DESC LIMIT 100').bind(decodeURIComponent(em[1])).all();return res({emails:r.results||[]});}const ev=p.match(/^\/api\/admin\/emails\/([0-9a-f-]{36})$/);if(ev&&req.method==='GET'){const row=await env.DB.prepare('SELECT * FROM email_log WHERE id=?').bind(ev[1]).first();if(!row)return res({error:'Email not found.'},404);return res({email:row});}const pl=p.match(/^\/api\/admin\/orders\/([^/]+)\/payment-link$/);if(pl&&req.method==='POST'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const url=clean(b.url,1000);if(!validPayUrl(url))return res({error:'Paste the full payment link, starting with https://'},400);const order=await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(pl[1]).first();if(!order)return res({error:'Order not found.'},404);let amount=b.amount===undefined||b.amount===''||b.amount===null?Number(order.subtotal_cents||0):Math.round(Number(b.amount)*100);if(!Number.isSafeInteger(amount)||amount<0)return res({error:'Enter a valid amount.'},400);const note=clean(b.note,500),ts=now(),lid=crypto.randomUUID(),sendEmail=b.send_email!==false;await env.DB.prepare('INSERT INTO payment_links(id,order_id,url,amount_cents,note,sent_at) VALUES(?,?,?,?,?,?)').bind(lid,order.id,url,amount,note,ts).run();const moveTo=['new','confirmed','processing','on_hold','payment_failed'].includes(order.status)?'awaiting_payment':order.status;const host=(()=>{try{return new URL(url).hostname}catch(e){return ''}})();const logNote=`${order.internal_notes?order.internal_notes+'\n':''}[${ts.slice(0,16).replace('T',' ')}] Payment link sent${sendEmail?' by email':''} for $${(amount/100).toFixed(2)} (${host}).`;await env.DB.prepare('UPDATE orders SET status=?,internal_notes=?,updated_at=? WHERE id=?').bind(moveTo,clean(logNote,5000),ts,order.id).run();const amt=`$${(amount/100).toFixed(2)} ${order.currency||'USD'}`;let queued=false;if(sendEmail&&validEmail(order.email)){queued=true;const intro=`Your Stoich Provisions order #${order.order_number} is confirmed. Use the secure link below to pay ${amt} by card.`;const details=[['Order number',`#${order.order_number}`],['Amount due',amt],['Items',JSON.parse(order.items_json||'[]').map(i=>`${i.quantity} × ${i.title}${i.variant?' — '+i.variant:''}`).join('; ')||'—'],...(Number(order.discount_cents)?[['Discount',`-$${(Number(order.discount_cents)/100).toFixed(2)}`]]:[]),...(Number(order.rent_credit_cents)?[['Rent credit',`-$${(Number(order.rent_credit_cents)/100).toFixed(2)}${order.rent_credit_note?' · '+order.rent_credit_note:''}`]]:[]),['Fulfillment',order.fulfillment_method],...(note?[['Note from us',note]]:[])];const body=`Hi ${order.customer_name||'there'},\n\n${intro}\n\nPay here: ${url}\n\n${details.map(([k,v])=>`${k}: ${v}`).join('\n')}\n\nIf you have any questions, reply to this email.\n\nStoich Provisions`;const html=brandedEmail('Your payment link',intro,order.order_number,details,'This link goes to our payment provider. Stoich Provisions never asks for your card number by email, text or phone. Reply to this email if anything looks wrong.',{label:`Pay ${amt}`,url});ctx.waitUntil((async()=>{try{const ok=await sendGmail(env,order.email,`Pay for your Stoich Provisions order #${order.order_number}`,body,html,{orderId:order.id,kind:'payment_link'});if(!ok)console.error('Payment link email not sent for order',order.order_number);}catch(e){console.error('Payment link email error:',String(e));}})());}return res({ok:true,status:moveTo,url,amount_cents:amount,sent_at:ts,email_queued:queued},201);}const pm=p.match(/^\/api\/admin\/orders\/([^/]+)\/payments$/);if(pm&&req.method==='GET'){const order=await env.DB.prepare('SELECT id,order_number,customer_name,email,currency,subtotal_cents,status FROM orders WHERE id=?').bind(pm[1]).first();if(!order)return res({error:'Order not found.'},404);const pay=await env.DB.prepare('SELECT * FROM order_payments WHERE order_id=? ORDER BY created_at').bind(pm[1]).all();const payments=pay.results||[];const paid=payments.filter(x=>x.kind==='payment').reduce((s,x)=>s+x.amount_cents,0),refunded=payments.filter(x=>x.kind==='refund').reduce((s,x)=>s+x.amount_cents,0);return res({order,payments,paid_cents:paid,refunded_cents:refunded,balance_cents:Math.max(0,Number(order.subtotal_cents||0)-paid+refunded)});}if(pm&&req.method==='POST'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const order=await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(pm[1]).first();if(!order)return res({error:'Order not found.'},404);const kind=b.kind==='refund'?'refund':'payment',amount=Math.round(Number(b.amount)*100),method=clean(b.method,80),reference=clean(b.reference,150),notes=clean(b.notes,1000);if(!Number.isSafeInteger(amount)||amount<=0)return res({error:'Enter an amount greater than zero.'},400);if(!method)return res({error:'Enter the payment/refund method.'},400);const id=crypto.randomUUID(),ts=now();await env.DB.prepare('INSERT INTO order_payments(id,order_id,kind,amount_cents,method,reference,notes,created_at) VALUES(?,?,?,?,?,?,?,?)').bind(id,order.id,kind,amount,method,reference,notes,ts).run();const all=await env.DB.prepare('SELECT kind,amount_cents FROM order_payments WHERE order_id=?').bind(order.id).all();const payments=all.results||[],paid=payments.filter(x=>x.kind==='payment').reduce((s,x)=>s+x.amount_cents,0),refunded=payments.filter(x=>x.kind==='refund').reduce((s,x)=>s+x.amount_cents,0),net=paid-refunded;let nextStatus=order.status;if(kind==='refund')nextStatus='refunded';else if(net>=Number(order.subtotal_cents||0))nextStatus='paid';else nextStatus='partially_paid';if(nextStatus!==order.status)await env.DB.prepare('UPDATE orders SET status=?,updated_at=? WHERE id=?').bind(nextStatus,ts,order.id).run();if(validEmail(order.email)){const currency=order.currency||'USD',label=kind==='refund'?'Refund receipt':'Payment receipt',intro=kind==='refund'?`A refund of $${(amount/100).toFixed(2)} has been recorded for order #${order.order_number}.`:`We have recorded your payment of $${(amount/100).toFixed(2)} for order #${order.order_number}.`;const orderedItems=JSON.parse(order.items_json||'[]').map(i=>`${Number(i.quantity)||0} × ${i.title||'Item'}${i.variant?' — '+i.variant:''} (${`$${((Number(i.line_total_cents)||0)/100).toFixed(2)}`})`).join('; ')||'No item details available';const details=[['Receipt type',label],['Order number',`#${order.order_number}`],['Customer',order.customer_name],['Items ordered',orderedItems],['Transaction date',ts],['Transaction',kind==='refund'?'Refund':'Payment'],['Amount',`$${(amount/100).toFixed(2)} ${currency}`],['Method',method],['Reference',reference||'Not provided'],['Order subtotal',`$${(Number(order.subtotal_cents||0)/100).toFixed(2)} ${currency}`],['Total payments',`$${(paid/100).toFixed(2)} ${currency}`],['Total refunds',`$${(refunded/100).toFixed(2)} ${currency}`],['Net paid',`$${(net/100).toFixed(2)} ${currency}`],['Remaining balance',`$${(Math.max(0,Number(order.subtotal_cents||0)-net)/100).toFixed(2)} ${currency}`],['Order status',nextStatus.replace(/_/g,' ').replace(/\b\w/g,c=>c.toUpperCase())],['Notes',notes||'—']];const body=`${label} — Stoich Provisions\n\n${intro}\n\n${details.map(([k,v])=>`${k}: ${v}`).join('\n')}\n\nKeep this email for your records. This receipt confirms only the transaction listed above.`;const html=brandedEmail(label,intro,order.order_number,details,'Please keep this email for your records. This email confirms only the transaction listed above; it is not a tax invoice unless separately issued.');ctx.waitUntil((async()=>{try{const ok=await sendGmail(env,order.email,`Stoich Provisions ${label} — Order #${order.order_number}`,body,html,{orderId:order.id,kind:kind==='refund'?'refund_receipt':'payment_receipt'});if(!ok)console.error('Receipt email not sent for order',order.order_number);}catch(e){console.error('Receipt email error:',String(e));}try{await sendShopPaidCopy(env,order,{kind,amount,status:nextStatus,details});}catch(e){console.error('Shop receipt copy error:',String(e));}})());}return res({ok:true,payment_id:id,status:nextStatus,paid_cents:paid,refunded_cents:refunded,balance_cents:Math.max(0,Number(order.subtotal_cents||0)-net),receipt_email_queued:validEmail(order.email)} ,201);}const m=p.match(/^\/api\/admin\/orders\/([^/]+)$/);if(m&&req.method==='DELETE'){await env.DB.prepare('DELETE FROM order_payments WHERE order_id=?').bind(m[1]).run();await env.DB.prepare('DELETE FROM pickup_box_codes WHERE order_id=?').bind(m[1]).run();await env.DB.prepare('DELETE FROM payment_links WHERE order_id=?').bind(m[1]).run();const result=await env.DB.prepare('DELETE FROM orders WHERE id=?').bind(m[1]).run();if(!result.meta||!result.meta.changes)return res({error:'Order not found.'},404);return res({ok:true,message:'Order deleted.'});}if(m&&req.method==='PATCH'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const sets=[],a=[];let previousOrder=null,statusChanged=false;if(b.status!==undefined){if(!STATUSES.includes(b.status))return res({error:'Invalid status.'},400);previousOrder=await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(m[1]).first();if(!previousOrder)return res({error:'Order not found.'},404);statusChanged=previousOrder.status!==b.status;sets.push('status=?');a.push(b.status)}if(b.internal_notes!==undefined){sets.push('internal_notes=?');a.push(clean(b.internal_notes,5000))}if(!sets.length)return res({error:'No changes provided.'},400);sets.push('updated_at=?');a.push(now(),m[1]);const updateResult=await env.DB.prepare('UPDATE orders SET '+sets.join(',')+' WHERE id=?').bind(...a).run();if(!updateResult.meta?.changes)return res({error:'Order not found.'},404);if(statusChanged&&previousOrder&&b.status==='paid'){ctx.waitUntil(sendShopPaidCopy(env,previousOrder,{kind:'status',status:'paid'}).catch(e=>console.error('Shop paid copy error:',String(e))));}if(statusChanged&&previousOrder&&validEmail(previousOrder.email)){const customerStatus=String(b.status).replace(/_/g,' ').replace(/\b\w/g,c=>c.toUpperCase());const intro=`The status of your Stoich Provisions order request #${previousOrder.order_number} has been updated.`;const details=[['Order number',`#${previousOrder.order_number}`],['New status',customerStatus],['Estimated subtotal',`$${(Number(previousOrder.subtotal_cents||0)/100).toFixed(2)} ${previousOrder.currency||'USD'}`]];const body=`Hello ${previousOrder.customer_name||'there'},\n\n${intro}\n\n${details.map(([k,v])=>`${k}: ${v}`).join('\n')}\n\nThis is an order request, not confirmation of payment or guaranteed stock availability. Our team will contact you if any further information or action is needed.\n\nThank you,\nStoich Provisions`;const html=brandedEmail('Order status updated',intro,previousOrder.order_number,details,'This status update does not confirm payment or guarantee stock availability. If you have questions, please contact our team.');ctx.waitUntil((async()=>{try{const sent=await sendGmail(env,previousOrder.email,`Stoich Provisions order #${previousOrder.order_number} status update`,body,html,{orderId:previousOrder.id,kind:'status_update'});if(!sent)console.error('Customer status email was not sent for order',previousOrder.order_number);}catch(e){console.error('Customer status email error:',String(e));}})());}return res({ok:true,email_queued:statusChanged&&!!previousOrder&&validEmail(previousOrder.email)});}if(p==='/api/admin/recipients'&&req.method==='GET'){const r=await env.DB.prepare('SELECT id,email,enabled,created_at FROM notification_emails ORDER BY email').all();return res({recipients:r.results||[]});}if(p==='/api/admin/recipients'&&req.method==='POST'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const email=clean(b.email,254).toLowerCase();if(!validEmail(email))return res({error:'Enter a valid email address.'},400);await env.DB.prepare('INSERT OR IGNORE INTO notification_emails(email,enabled,created_at) VALUES(?,1,?)').bind(email,now()).run();await env.DB.prepare('UPDATE notification_emails SET enabled=1 WHERE email=?').bind(email).run();return res({ok:true},201);}const rm=p.match(/^\/api\/admin\/recipients\/(\d+)$/);if(rm&&req.method==='PATCH'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}await env.DB.prepare('UPDATE notification_emails SET enabled=? WHERE id=?').bind(b.enabled?1:0,Number(rm[1])).run();return res({ok:true});}/* ---------- sale rules ---------- */
if(p==='/api/admin/discounts'&&req.method==='GET'){const rules=await loadRules(env);return res({rules:rules.map(r=>({...r,percent:Number(r.percent),active:Number(r.active)?1:0,live:ruleLive(r)?1:0})),scopes:SCOPES,black_friday_preset:BLACK_FRIDAY});}
if(p==='/api/admin/discounts'&&req.method==='POST'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}
 if(b.preset==='black_friday'){const existing=(await loadRules(env)).map(r=>r.label);const starts=normStart(b.starts_at),ends=normEnd(b.ends_at),ts=now();let added=0;for(const r of BLACK_FRIDAY){if(existing.includes(r.label))continue;await env.DB.prepare('INSERT INTO discount_rules(id,label,scope,match_value,percent,active,starts_at,ends_at,created_at) VALUES(?,?,?,?,?,1,?,?,?)').bind(crypto.randomUUID(),r.label,r.scope,r.match_value,r.percent,starts,ends,ts).run();added++;}return res({ok:true,added,message:added?`Added ${added} Black Friday rule${added===1?'':'s'}.`:'Those Black Friday rules are already set up.'},201);}
 const label=clean(b.label,120),scope=clean(b.scope,20),match=clean(b.match_value,120),percent=Number(b.percent);
 if(!label)return res({error:'Give the discount a name customers will understand.'},400);
 if(!SCOPES.includes(scope))return res({error:'Choose what the discount applies to.'},400);
 if(scope!=='all'&&!match)return res({error:'Enter the brand, product type, tag or handle to match.'},400);
 if(!pctOk(percent))return res({error:'Enter a percentage between 0 and 90.'},400);
 const id=crypto.randomUUID();await env.DB.prepare('INSERT INTO discount_rules(id,label,scope,match_value,percent,active,starts_at,ends_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)').bind(id,label,scope,scope==='all'?'':match,percent,b.active===false?0:1,normStart(b.starts_at),normEnd(b.ends_at),now()).run();
 return res({ok:true,id},201);}
const dr=p.match(/^\/api\/admin\/discounts\/([0-9a-f-]{36})$/);
if(dr&&req.method==='PATCH'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const sets=[],a=[];
 if(b.label!==undefined){const v=clean(b.label,120);if(!v)return res({error:'Give the discount a name.'},400);sets.push('label=?');a.push(v);}
 if(b.scope!==undefined){if(!SCOPES.includes(clean(b.scope,20)))return res({error:'Choose what the discount applies to.'},400);sets.push('scope=?');a.push(clean(b.scope,20));}
 if(b.match_value!==undefined){sets.push('match_value=?');a.push(clean(b.match_value,120));}
 if(b.percent!==undefined){if(!pctOk(Number(b.percent)))return res({error:'Enter a percentage between 0 and 90.'},400);sets.push('percent=?');a.push(Number(b.percent));}
 if(b.active!==undefined){sets.push('active=?');a.push(b.active?1:0);}
 if(b.starts_at!==undefined){sets.push('starts_at=?');a.push(normStart(b.starts_at));}
 if(b.ends_at!==undefined){sets.push('ends_at=?');a.push(normEnd(b.ends_at));}
 if(!sets.length)return res({error:'No changes provided.'},400);a.push(dr[1]);
 const r=await env.DB.prepare('UPDATE discount_rules SET '+sets.join(',')+' WHERE id=?').bind(...a).run();
 if(!r.meta?.changes)return res({error:'Discount not found.'},404);return res({ok:true});}
if(dr&&req.method==='DELETE'){const r=await env.DB.prepare('DELETE FROM discount_rules WHERE id=?').bind(dr[1]).run();if(!r.meta?.changes)return res({error:'Discount not found.'},404);return res({ok:true});}

/* ---------- merchant accounts ---------- */
if(p==='/api/admin/merchants'&&req.method==='GET'){const r=await env.DB.prepare('SELECT * FROM merchants ORDER BY company, username').all();const rows=(r.results||[]).map(merchantRow);const counts=await env.DB.prepare("SELECT merchant_id, COUNT(*) n, SUM(subtotal_cents) spent FROM orders WHERE merchant_id<>'' GROUP BY merchant_id").all();const by={};for(const c of counts.results||[])by[c.merchant_id]={orders:Number(c.n)||0,spent_cents:Number(c.spent)||0};const rt=await env.DB.prepare('SELECT * FROM merchant_rates ORDER BY match_value').all();const rates={};for(const r of rt.results||[])(rates[r.merchant_id]=rates[r.merchant_id]||[]).push({id:r.id,scope:r.scope,match_value:r.match_value,percent:Number(r.percent)});return res({merchants:rows.map(m=>({...m,...(by[m.id]||{orders:0,spent_cents:0}),rates:rates[m.id]||[]})),scopes:SCOPES});}
if(p==='/api/admin/merchants'&&req.method==='POST'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}
 const username=clean(b.username,40).toLowerCase(),company=clean(b.company,150),password=String(b.password??'');
 if(!USERNAME_RE.test(username))return res({error:'Username must be 3–40 characters: lowercase letters, numbers, dots, dashes or underscores.'},400);
 if(!company)return res({error:'Enter the company name.'},400);
 if(password.length<8)return res({error:'Set a password of at least 8 characters.'},400);
 const email=clean(b.email,254).toLowerCase();if(email&&!validEmail(email))return res({error:'Enter a valid email address or leave it blank.'},400);
 const pct=b.discount_percent===''||b.discount_percent==null?0:Number(b.discount_percent);
 if(pct&&!pctOk(pct))return res({error:'Merchant discount must be between 0 and 90 percent.'},400);
 let pw;try{pw=await hashPassword(password);}catch(e){console.error('Password hashing failed:',String(e));return res({error:'Could not secure that password on this plan. Tell Claude the exact wording of this message.'},500);}
 const id=crypto.randomUUID();
 try{await env.DB.prepare('INSERT INTO merchants(id,username,company,contact_name,email,phone,password_hash,password_salt,password_iterations,discount_percent,active,notes,created_at,last_login_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,username,company,clean(b.contact_name,150),email,clean(b.phone,60),pw.hash,pw.salt,pw.iterations,pct,b.active===false?0:1,clean(b.notes,1000),now(),'').run();}
 catch(e){return res({error:String(e).includes('UNIQUE')?'That username is already taken.':'Could not create the account.'},409);}
 return res({ok:true,id,username},201);}
const mr=p.match(/^\/api\/admin\/merchants\/([0-9a-f-]{36})$/);
if(mr&&req.method==='PATCH'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}const sets=[],a=[];
 if(b.company!==undefined){const v=clean(b.company,150);if(!v)return res({error:'Enter the company name.'},400);sets.push('company=?');a.push(v);}
 if(b.contact_name!==undefined){sets.push('contact_name=?');a.push(clean(b.contact_name,150));}
 if(b.email!==undefined){const v=clean(b.email,254).toLowerCase();if(v&&!validEmail(v))return res({error:'Enter a valid email address or leave it blank.'},400);sets.push('email=?');a.push(v);}
 if(b.phone!==undefined){sets.push('phone=?');a.push(clean(b.phone,60));}
 if(b.notes!==undefined){sets.push('notes=?');a.push(clean(b.notes,1000));}
  if(b.discount_percent!==undefined){const pct=b.discount_percent===''||b.discount_percent==null?0:Number(b.discount_percent);if(!ratePctOk(pct))return res({error:'Merchant discount must be between 0 and 90 percent.'},400);sets.push('discount_percent=?');a.push(pct);}
 if(b.bonus_percent!==undefined){const pct=b.bonus_percent===''||b.bonus_percent==null?0:Number(b.bonus_percent);if(!ratePctOk(pct))return res({error:'The extra percentage must be between 0 and 90.'},400);sets.push('bonus_percent=?');a.push(pct);}
 if(b.active!==undefined){sets.push('active=?');a.push(b.active?1:0);}
 if(b.password!==undefined){const pwd=String(b.password);if(pwd.length<8)return res({error:'Set a password of at least 8 characters.'},400);let pw;try{pw=await hashPassword(pwd);}catch(e){console.error('Password hashing failed:',String(e));return res({error:'Could not secure that password on this plan. Tell Claude the exact wording of this message.'},500);}sets.push('password_hash=?','password_salt=?','password_iterations=?');a.push(pw.hash,pw.salt,pw.iterations);}
 if(!sets.length)return res({error:'No changes provided.'},400);a.push(mr[1]);
 const r=await env.DB.prepare('UPDATE merchants SET '+sets.join(',')+' WHERE id=?').bind(...a).run();
 if(!r.meta?.changes)return res({error:'Merchant account not found.'},404);
 // A new password or a switched-off account ends any session already signed in.
 if(b.password!==undefined||b.active===false)await env.DB.prepare('DELETE FROM merchant_sessions WHERE merchant_id=?').bind(mr[1]).run();
 return res({ok:true});}
if(mr&&req.method==='DELETE'){await env.DB.prepare('DELETE FROM merchant_sessions WHERE merchant_id=?').bind(mr[1]).run();const r=await env.DB.prepare('DELETE FROM merchants WHERE id=?').bind(mr[1]).run();if(!r.meta?.changes)return res({error:'Merchant account not found.'},404);return res({ok:true,message:'Merchant account deleted. Past orders keep the company name.'});}

/* ---------- a one-off discount on a single order ---------- */
const mrt=p.match(/^\/api\/admin\/merchants\/([0-9a-f-]{36})\/rates$/);
if(mrt&&req.method==='POST'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}
 const scope=clean(b.scope,20)||'vendor',match=clean(b.match_value,120),percent=Number(b.percent);
 if(!SCOPES.includes(scope))return res({error:'Choose what the rate applies to.'},400);
 if(scope!=='all'&&!match)return res({error:'Enter the brand, product type, tag or handle this rate is for.'},400);
 if(!ratePctOk(percent))return res({error:'Enter a percentage between 0 and 90. Use 0 for brands they get nothing off.'},400);
 const owner=await env.DB.prepare('SELECT id FROM merchants WHERE id=?').bind(mrt[1]).first();
 if(!owner)return res({error:'Merchant account not found.'},404);
 // One rate per brand per account: setting the same one again replaces it.
 await env.DB.prepare('DELETE FROM merchant_rates WHERE merchant_id=? AND scope=? AND lower(match_value)=lower(?)').bind(mrt[1],scope,scope==='all'?'':match).run();
 const id=crypto.randomUUID();
 await env.DB.prepare('INSERT INTO merchant_rates(id,merchant_id,scope,match_value,percent,created_at) VALUES(?,?,?,?,?,?)').bind(id,mrt[1],scope,scope==='all'?'':match,percent,now()).run();
 return res({ok:true,id},201);}
const mrd=p.match(/^\/api\/admin\/merchants\/([0-9a-f-]{36})\/rates\/([0-9a-f-]{36})$/);
if(mrd&&req.method==='DELETE'){const r=await env.DB.prepare('DELETE FROM merchant_rates WHERE id=? AND merchant_id=?').bind(mrd[2],mrd[1]).run();if(!r.meta?.changes)return res({error:'Rate not found.'},404);return res({ok:true});}

/* ---------- rent credit on one invoice ----------
   Not a discount: the goods keep their price and the credit comes off what is owed, so it is
   recorded and shown separately. It still lowers the subtotal that payment links and balances read. */
const rc=p.match(/^\/api\/admin\/orders\/([^/]+)\/rent-credit$/);
if(rc&&req.method==='POST'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}
 const order=await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(rc[1]).first();
 if(!order)return res({error:'Order not found.'},404);
 const gross=Number(order.gross_cents||0)||Number(order.subtotal_cents||0)+Number(order.discount_cents||0)+Number(order.rent_credit_cents||0);
 const disc=Number(order.discount_cents||0),due=gross-disc;
 const amt=Math.round(Number(b.amount)*100);
 if(!Number.isFinite(amt)||amt<0)return res({error:'Enter a credit of zero or more.'},400);
 if(amt>due)return res({error:`That is more than the $${(due/100).toFixed(2)} owed on this order.`},400);
 const note=clean(b.note,150)||'Rent credit',ts=now(),subtotal=due-amt;
 const line=amt?`[${ts.slice(0,16).replace('T',' ')}] Rent credit of $${(amt/100).toFixed(2)} applied (${note}). Amount due is now $${(subtotal/100).toFixed(2)}.`:`[${ts.slice(0,16).replace('T',' ')}] Rent credit removed. Amount due is now $${(subtotal/100).toFixed(2)}.`;
 await env.DB.prepare('UPDATE orders SET gross_cents=?,rent_credit_cents=?,rent_credit_note=?,subtotal_cents=?,internal_notes=?,updated_at=? WHERE id=?').bind(gross,amt,amt?note:'',subtotal,clean(`${order.internal_notes?order.internal_notes+'\n':''}${line}`,5000),ts,order.id).run();
 return res({ok:true,gross_cents:gross,discount_cents:disc,rent_credit_cents:amt,subtotal_cents:subtotal});}
const od=p.match(/^\/api\/admin\/orders\/([^/]+)\/discount$/);
if(od&&req.method==='POST'){let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}
 const order=await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(od[1]).first();
 if(!order)return res({error:'Order not found.'},404);
 const gross=Number(order.gross_cents||0)||Number(order.subtotal_cents||0)+Number(order.discount_cents||0)+Number(order.rent_credit_cents||0);
 const rent=Number(order.rent_credit_cents||0);
 let cents;
 if(b.percent!==undefined&&b.percent!==''&&b.percent!==null){const pct=Number(b.percent);if(!Number.isFinite(pct)||pct<0||pct>90)return res({error:'Enter a percentage between 0 and 90.'},400);cents=Math.round(gross*pct/100);}
 else{const amt=Number(b.amount);if(!Number.isFinite(amt)||amt<0)return res({error:'Enter a discount amount of zero or more.'},400);cents=Math.round(amt*100);}
 if(cents+rent>gross)return res({error:rent?`That leaves less than the $${(rent/100).toFixed(2)} rent credit already on this order. Total is $${(gross/100).toFixed(2)}.`:`That is more than the order total of $${(gross/100).toFixed(2)}.`},400);
 const reason=clean(b.reason,150)||'Manual discount',ts=now(),subtotal=gross-cents-rent;
 const applied=cents?[{id:'manual',label:reason,percent:Math.round(cents/gross*1000)/10,cents}]:[];
 const note=`${order.internal_notes?order.internal_notes+'\n':''}[${ts.slice(0,16).replace('T',' ')}] Discount set to $${(cents/100).toFixed(2)} (${reason}). Order total is now $${(subtotal/100).toFixed(2)}.`;
 await env.DB.prepare('UPDATE orders SET gross_cents=?,discount_cents=?,discount_json=?,subtotal_cents=?,internal_notes=?,updated_at=? WHERE id=?').bind(gross,cents,JSON.stringify(applied),subtotal,clean(note,5000),ts,order.id).run();
 return res({ok:true,gross_cents:gross,discount_cents:cents,rent_credit_cents:rent,subtotal_cents:subtotal});}
/* ---------- gift cards (order desk) ---------- */
if(p==='/api/admin/gift-cards'&&req.method==='GET'){
 const q=clean(u.searchParams.get('q'),100),status=clean(u.searchParams.get('status'),20);
 let sql='SELECT * FROM gift_cards',w=[],a=[];
 if(q){const asCode=gcNormCode(q);w.push('(code=? OR card_no LIKE ? OR purchaser_name LIKE ? OR purchaser_email LIKE ? OR recipient_name LIKE ? OR recipient_email LIKE ? OR swipe_reference LIKE ?)');a.push(asCode||'-',...Array(6).fill(`%${q}%`));}
 if(status&&GC_STATUSES.includes(status))
  {if(status==='active'){w.push("status='active' AND balance_cents>0 AND (expires_at='' OR expires_at>?)");a.push(now());}
   else if(status==='expired'){w.push("status<>'void' AND expires_at<>'' AND expires_at<=?");a.push(now());}
   else if(status==='redeemed'){w.push("status<>'void' AND balance_cents<=0");}
   else{w.push('status=?');a.push(status);}}
 if(w.length)sql+=' WHERE '+w.join(' AND ');
 sql+=' ORDER BY created_at DESC LIMIT 250';
 const r=await env.DB.prepare(sql).bind(...a).all();
 /* Outstanding is what the shop still owes in goods - the number to watch, and the one that has to
    be reconciled against what SwipeSimple took in for gift card sales. */
 const t=await env.DB.prepare("SELECT COALESCE(SUM(initial_cents),0) AS issued, COALESCE(SUM(CASE WHEN status<>'void' AND (expires_at='' OR expires_at>?) THEN balance_cents ELSE 0 END),0) AS outstanding, COUNT(*) AS n FROM gift_cards").bind(now()).first();
 return res({cards:(r.results||[]).map(gcRow),issued_cents:Number(t?.issued||0),outstanding_cents:Number(t?.outstanding||0),count:Number(t?.n||0),statuses:GC_STATUSES});}
if(p==='/api/admin/gift-cards'&&req.method==='POST'){
 let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}
 const cents=Math.round(Number(b.amount)*100);
 if(!Number.isSafeInteger(cents)||cents<100||cents>1000000)return res({error:'Enter a value between $1.00 and $10,000.00.'},400);
 const channel=GC_CHANNELS.includes(clean(b.channel,20))?clean(b.channel,20):'swipesimple';
 const swipeRef=clean(b.swipe_reference,120);
 if(channel==='swipesimple'&&!swipeRef)return res({error:'Paste the SwipeSimple transaction reference from the receipt, so this card can be matched to the sale.'},400);
 const last4=clean(b.swipe_last4,4).replace(/\D/g,'');
 const purchaser_email=clean(b.purchaser_email,254).toLowerCase(),recipient_email=clean(b.recipient_email,254).toLowerCase();
 if(purchaser_email&&!validEmail(purchaser_email))return res({error:'That buyer email does not look right.'},400);
 if(recipient_email&&!validEmail(recipient_email))return res({error:'That recipient email does not look right.'},400);
 const expires=normEnd(b.expires_at);
 /* Staff type the No. printed on the physical card. It is the key, so a number already in use has to
    be refused loudly - quietly reusing it would merge two customers' balances. */
 const cardNo=clean(b.card_no,40),code=gcNormCode(cardNo);
 if(!code)return res({error:"Enter the No. printed on the card (letters and numbers, up to 24 characters)."},400);
 const taken=await gcFind(env,code);
 if(taken)return res({error:`Card No. ${taken.card_no||taken.code} is already in use — ${gcMoney(taken.initial_cents)} issued on ${String(taken.created_at).slice(0,10)}. Use a different card.`},409);
 const ts=now();let card=null;
 try{
  await env.DB.prepare('INSERT INTO gift_cards(id,code,card_no,created_at,updated_at,status,initial_cents,balance_cents,currency,purchaser_name,purchaser_email,purchaser_phone,recipient_name,recipient_email,message,channel,swipe_reference,swipe_last4,issued_by,expires_at,notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
   .bind(crypto.randomUUID(),code,cardNo,ts,ts,'active',cents,cents,'USD',clean(b.purchaser_name,120),purchaser_email,clean(b.purchaser_phone,40),clean(b.recipient_name,120),recipient_email,clean(b.message,500),channel,swipeRef,last4,clean(b.issued_by,80),expires,clean(b.notes,1000)).run();
  card=await gcFind(env,code);
 }catch(e){
  /* Two tills activating the same card at once: the index decides, the loser is told. */
  if(/UNIQUE/i.test(String(e)))return res({error:`Card No. ${cardNo} was just used on another device. Use a different card.`},409);
  throw e;
 }
 if(!card)return res({error:'Could not activate that card just now. Please try again.'},500);
 await gcLogTxn(env,card,'issue',cents,cents,{swipe_reference:swipeRef,staff:clean(b.issued_by,80),notes:clean(b.notes,1000)});
 let queued=false;
 /* Cards are printed and handed over, so nothing is emailed unless the desk asks for it. */
 if(b.send_email===true&&(validEmail(recipient_email)||validEmail(purchaser_email))){queued=true;ctx.waitUntil(gcSendIssued(env,card).then(ok=>{if(!ok)console.error('Gift card email not sent for',card.code);}).catch(e=>console.error('Gift card email error:',String(e))));}
 return res({ok:true,card:gcRow(card),email_queued:queued},201);}
/* Everything, not the 250 the list shows: this is the accounting copy. */
if(p==='/api/admin/gift-cards/export'&&req.method==='GET'){
 const type=clean(u.searchParams.get('type'),20)==='activity'?'activity':'cards';
 const stamp=now().slice(0,10);
 if(type==='activity'){
  const r=await env.DB.prepare('SELECT t.*,c.card_no,c.code FROM gift_card_txns t JOIN gift_cards c ON c.id=t.card_id ORDER BY t.created_at').all();
  const rows=[['Date','Card No.','Type','Amount','Balance after','Order','SwipeSimple ref','Staff','Notes']];
  for(const t of r.results||[])rows.push([String(t.created_at).replace('T',' ').slice(0,19),t.card_no||t.code,t.kind,csvMoney(t.amount_cents),csvMoney(t.balance_after_cents),t.order_id,t.swipe_reference,t.staff,t.notes]);
  return csvResponse(rows,`stoich-gift-card-activity-${stamp}.csv`);
 }
 const r=await env.DB.prepare('SELECT * FROM gift_cards ORDER BY created_at DESC').all();
 const rows=[['Card No.','Status','Value','Redeemed','Balance','Currency','Paid by','SwipeSimple ref','Card last 4','Buyer','Buyer email','Buyer phone','Recipient','Recipient email','Issued by','Issued','Last used','Expires','Notes']];
 for(const c of r.results||[])rows.push([c.card_no||c.code,gcState(c),csvMoney(c.initial_cents),csvMoney(Number(c.initial_cents||0)-Number(c.balance_cents||0)),csvMoney(c.balance_cents),c.currency||'USD',c.channel,c.swipe_reference,c.swipe_last4,c.purchaser_name,c.purchaser_email,c.purchaser_phone,c.recipient_name,c.recipient_email,c.issued_by,String(c.created_at).replace('T',' ').slice(0,19),String(c.updated_at).replace('T',' ').slice(0,19),c.expires_at?String(c.expires_at).slice(0,10):'',c.notes]);
 return csvResponse(rows,`stoich-gift-cards-${stamp}.csv`);}
const gc=p.match(/^\/api\/admin\/gift-cards\/([^/]+)$/);
if(gc&&req.method==='GET'){
 const code=gcNormCode(decodeURIComponent(gc[1]));const card=code?await gcFind(env,code):null;
 if(!card)return res({error:'No gift certificate with that code.'},404);
 const t=await env.DB.prepare('SELECT * FROM gift_card_txns WHERE card_id=? ORDER BY created_at').bind(card.id).all();
 return res({card:gcRow(card),txns:t.results||[]});}
if(gc&&req.method==='PATCH'){
 let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}
 const code=gcNormCode(decodeURIComponent(gc[1]));const card=code?await gcFind(env,code):null;
 if(!card)return res({error:'No gift certificate with that code.'},404);
 const want=clean(b.status,20);
 if(want!=='void'&&want!=='active')return res({error:"Set the status to 'void' or back to 'active'."},400);
 if(want==='void'&&card.status==='void')return res({error:'That card is already void.'},409);
 const ts=now();
 await env.DB.prepare('UPDATE gift_cards SET status=?,updated_at=? WHERE id=?').bind(want,ts,card.id).run();
 await gcLogTxn(env,card,want==='void'?'void':'reinstate',0,Number(card.balance_cents||0),{staff:clean(b.staff,80),notes:clean(b.reason,1000)});
 const fresh=await gcFind(env,card.code);
 return res({ok:true,card:gcRow(fresh)});}
const gcr=p.match(/^\/api\/admin\/gift-cards\/([^/]+)\/redeem$/);
if(gcr&&req.method==='POST'){
 let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}
 const code=gcNormCode(decodeURIComponent(gcr[1]));const card=code?await gcFind(env,code):null;
 if(!card)return res({error:'No gift certificate with that code.'},404);
 /* A till gets double-tapped. If the same client_txn_id has already been taken, hand back the
    result of that first redemption instead of taking the money twice. */
 const clientId=clean(b.client_txn_id,80);
 if(clientId){const prior=await env.DB.prepare('SELECT * FROM gift_card_txns WHERE client_txn_id=?').bind(clientId).first();
  if(prior)return res({ok:true,repeat:true,redeemed_cents:Number(prior.amount_cents||0),balance_cents:Number(prior.balance_after_cents||0),card:gcRow(await gcFind(env,card.code))});}
 const state=gcState(card);
 if(state!=='active')return res({error:state==='void'?'That card was voided.':state==='expired'?`That card expired on ${card.expires_at.slice(0,10)}.`:'That card has no balance left.'},409);
 const cents=Math.round(Number(b.amount)*100);
 if(!Number.isSafeInteger(cents)||cents<=0)return res({error:'Enter an amount greater than zero.'},400);
 if(cents>Number(card.balance_cents))return res({error:`That card only has ${gcMoney(card.balance_cents)} left. Take the rest on SwipeSimple.`},409);
 const ts=now(),left=Number(card.balance_cents)-cents;
 /* The balance is checked again inside the UPDATE, so two tills redeeming the same code at the same
    moment cannot both succeed and push it below zero. */
 const upd=await env.DB.prepare("UPDATE gift_cards SET balance_cents=balance_cents-?,status=CASE WHEN balance_cents-?<=0 THEN 'redeemed' ELSE 'active' END,updated_at=? WHERE id=? AND status='active' AND balance_cents>=?").bind(cents,cents,ts,card.id,cents).run();
 if(!upd.meta||!upd.meta.changes)return res({error:'That balance just changed. Look the card up again.'},409);
 await gcLogTxn(env,card,'redeem',cents,left,{order_id:b.order_id,swipe_reference:b.swipe_reference,staff:b.staff,notes:b.notes,client_txn_id:clientId});
 const fresh=await gcFind(env,card.code);
 return res({ok:true,redeemed_cents:cents,balance_cents:left,remaining_to_charge:true,card:gcRow(fresh)},201);}
const gca=p.match(/^\/api\/admin\/gift-cards\/([^/]+)\/adjust$/);
if(gca&&req.method==='POST'){
 let b;try{b=await req.json()}catch{return res({error:'Invalid request body.'},400)}
 const code=gcNormCode(decodeURIComponent(gca[1]));const card=code?await gcFind(env,code):null;
 if(!card)return res({error:'No gift certificate with that code.'},404);
 if(card.status==='void')return res({error:'That card was voided. Put it back to active before changing the balance.'},409);
 const cents=Math.round(Number(b.amount)*100);
 if(!Number.isSafeInteger(cents)||cents===0)return res({error:'Enter an amount to add, or a negative amount to take off.'},400);
 const reason=clean(b.reason,150);
 if(!reason)return res({error:'Say why the balance is changing — it stays on the card history.'},400);
 const left=Number(card.balance_cents)+cents;
 if(left<0)return res({error:`That card only has ${gcMoney(card.balance_cents)} on it.`},400);
 const ts=now();
 await env.DB.prepare("UPDATE gift_cards SET balance_cents=?,initial_cents=CASE WHEN ?>0 THEN initial_cents+? ELSE initial_cents END,status=CASE WHEN ?<=0 THEN 'redeemed' ELSE 'active' END,updated_at=? WHERE id=?").bind(left,cents,cents,left,ts,card.id).run();
 await gcLogTxn(env,card,cents>0?'topup':'adjust',cents,left,{swipe_reference:b.swipe_reference,staff:b.staff,notes:reason});
 const fresh=await gcFind(env,card.code);
 return res({ok:true,balance_cents:left,card:gcRow(fresh)},201);}
return res({error:'Admin endpoint not found.'},404);}return env.ASSETS.fetch(req);}};