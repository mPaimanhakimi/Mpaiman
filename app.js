"use strict";
var CATS=[["📱","موبایل و لوازم"],["💻","کمپیوتر"],["🛋️","اثاثیه خانه"],["🧶","فرش و گلیم"],["🚗","موتر و موترسایکل"],["👕","لباس"],["📚","کتاب"],["🔧","ابزار"]];
var CITIES=["کابل","هرات","بلخ (مزار شریف)","قندهار","ننگرهار (جلال‌آباد)","کندز","بامیان","بدخشان","غزنی","پکتیا"];
var ERR={invalid:"ورودی درست نیست",cooldown:"برای ارسال دوباره، یک دقیقه صبر کنید",locked:"به‌دلیل تلاش‌های ناموفق، موقتاً مسدود شد؛ ۱۵ دقیقه بعد دوباره امتحان کنید",too_many:"درخواست‌ها زیاد شد؛ کمی بعد دوباره امتحان کنید",send_failed:"ارسال کد ناموفق بود؛ دوباره امتحان کنید",expired:"کد منقضی شده؛ کد تازه بگیرید",bad_code:"کد اشتباه است",auth:"ابتدا وارد شوید",banned:"این حساب مسدود شده است",self:"آگهی خودتان را نمی‌توانید گزارش کنید",limit:"امروز بیش از حد آگهی ثبت کرده‌اید"};
var SUPPORT="",items=[],cat=-1,user=null,blobs=[],pend=null;
function $(i){return document.getElementById(i)}
function msg(e){return (e&&ERR[e.error])||"خطا؛ دوباره امتحان کنید"}
function api(p,o){o=o||{};o.credentials="same-origin";o.headers=Object.assign({"X-Requested-With":"dastdo"},o.headers||{});
 return fetch(p,o).then(function(r){return r.json().catch(function(){return{}}).then(function(j){if(!r.ok)throw j;return j})})}
function jpost(p,b){return api(p,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)})}
function fmt(n){return Number(n).toLocaleString("fa-AF")+" ؋"}
function esc(s){var d=document.createElement("div");d.textContent=s;return d.innerHTML}
function okImg(s){return /^\/uploads\/[a-f0-9]{32}\.jpg$/.test(s)}
function toast(m){var t=$("toast");t.textContent=m;t.style.display="block";setTimeout(function(){t.style.display="none"},2800)}
function fill(sel,arr,first){sel.innerHTML=(first?'<option value="-1">'+first+'</option>':"")+arr.map(function(x,i){return '<option value="'+i+'">'+x+'</option>'}).join("")}
fill($("city"),CITIES,"همه ولایت‌ها");fill($("f_city"),CITIES);fill($("f_cat"),CATS.map(function(c){return c[0]+" "+c[1]}));

function chips(){var h='<button class="chip" aria-pressed="'+(cat<0)+'" data-c="-1">همه</button>';
 CATS.forEach(function(c,i){h+='<button class="chip" aria-pressed="'+(cat===i)+'" data-c="'+i+'">'+c[0]+" "+c[1]+'</button>'});$("chips").innerHTML=h}
$("chips").addEventListener("click",function(e){var b=e.target.closest(".chip");if(!b)return;cat=+b.dataset.c;chips();render()});

function render(){
 var q=$("q").value.trim(),city=+$("city").value,s=$("sort").value;
 var list=items.filter(function(x){return(cat<0||x.c===cat)&&(city<0||x.v===city)&&(!q||(x.t+" "+x.d).indexOf(q)>-1)});
 if(s==="low")list.sort(function(a,b){return a.p-b.p});else if(s==="high")list.sort(function(a,b){return b.p-a.p});
 $("count").textContent=list.length+" آگهی";
 $("grid").innerHTML=list.length?list.map(function(x){return '<button class="item'+(x.vip?' vip':'')+'" data-id="'+x.id+'">'+(x.vip?'<span class="star">⭐ ویژه</span>':'')+'<div class="pic">'+(x.img&&okImg(x.img[0])?'<img alt="" loading="lazy" src="'+x.img[0]+'">':CATS[x.c][0])+'</div><div class="info"><h3>'+esc(x.t)+'</h3><div class="price">'+fmt(x.p)+'</div><div class="meta">'+CITIES[x.v]+'</div><span class="tag">'+esc(x.s)+'</span></div></button>'}).join(""):'<div class="empty" style="grid-column:1/-1">آگهی‌ای پیدا نشد. فیلتر را تغییر بدهید یا آگهی خودتان را ثبت کنید.</div>';
}
["q","city","sort"].forEach(function(i){$(i).addEventListener("input",render)});
function load(){return api("/api/listings").then(function(l){items=l;render()}).catch(function(){$("count").textContent="اتصال به سرور برقرار نشد"})}

$("grid").addEventListener("click",function(e){var b=e.target.closest(".item");if(!b)return;
 var x=items.filter(function(i){return i.id===+b.dataset.id})[0];if(!x)return;
 var imgs=(x.img||[]).filter(okImg).map(function(s){return '<img alt="" src="'+s+'">'}).join("");
 var act=x.ph?'<a class="btn" href="tel:'+esc(x.ph)+'">تماس با فروشنده</a><a class="btn alt" target="_blank" rel="noopener" href="https://wa.me/'+esc(x.ph.replace(/\D/g,""))+'">واتساپ</a>':'<button class="btn" id="needLogin">ورود برای دیدن شماره تماس</button>';
 $("viewBody").innerHTML='<div class="big">'+(imgs||CATS[x.c][0])+'</div><h2>'+esc(x.t)+'</h2><div class="price">'+fmt(x.p)+'</div><div class="meta">'+CITIES[x.v]+" — "+CATS[x.c][1]+" — حالت: "+esc(x.s)+'</div><p>'+esc(x.d||"")+'</p><div class="row">'+act+(x.mine?'<button class="btn alt" id="delV">حذف آگهی</button>'+(SUPPORT?'<button class="btn" id="vipV">⭐ ویژه کردن آگهی</button>':""):"")+(!x.mine&&user?'</div><div class="row"><select id="rsn" aria-label="دلیل گزارش"><option value="scam">فریب یا کلاهبرداری</option><option value="illegal">جنس ممنوع یا غیرقانونی</option><option value="abuse">محتوای نامناسب</option><option value="other">دلیل دیگر</option></select><button class="btn alt" id="rep">گزارش آگهی</button><button class="btn alt" id="blk">مسدود کردن فروشنده</button>':"")+'<button class="btn alt" id="closeV">بستن</button></div>';
 $("view").showModal();$("closeV").onclick=function(){$("view").close()};
 if($("needLogin"))$("needLogin").onclick=function(){$("view").close();openAuth()};
 if($("delV"))$("delV").onclick=function(){if(!confirm("این آگهی حذف شود؟"))return;api("/api/listings/"+x.id,{method:"DELETE"}).then(function(){$("view").close();toast("آگهی حذف شد");load()}).catch(function(er){toast(msg(er))})};
 if($("vipV"))$("vipV").onclick=function(){window.open("https://wa.me/"+SUPPORT+"?text="+encodeURIComponent("سلام، می‌خواهم آگهی شماره "+x.id+" را در دست دو «ویژه» کنم."),"_blank","noopener")};
 if($("rep"))$("rep").onclick=function(){jpost("/api/listings/"+x.id+"/report",{reason:$("rsn").value}).then(function(){$("view").close();toast("گزارش شما ثبت شد؛ متشکریم");load()}).catch(function(er){toast(msg(er))})};
 if($("blk"))$("blk").onclick=function(){if(!confirm("آگهی‌های این فروشنده دیگر به شما نشان داده نشود؟"))return;jpost("/api/listings/"+x.id+"/block-seller",{}).then(function(){$("view").close();toast("فروشنده مسدود شد");load()}).catch(function(er){toast(msg(er))})}
});
$("view").addEventListener("click",function(e){if(e.target===$("view"))$("view").close()});

/* ---- photos: resize in the browser to save mobile data; server re-encodes again ---- */
$("f_img").onchange=function(){var fs=Array.prototype.slice.call(this.files,0,3);blobs=[];$("thumbs").innerHTML="";
 fs.forEach(function(f){if(f.type.indexOf("image/")!==0)return;var u=URL.createObjectURL(f),im=new Image();
  im.onload=function(){var k=Math.min(1,1280/Math.max(im.width,im.height)),c=document.createElement("canvas");c.width=Math.round(im.width*k);c.height=Math.round(im.height*k);
   c.getContext("2d").drawImage(im,0,0,c.width,c.height);URL.revokeObjectURL(u);
   c.toBlob(function(b){if(!b)return;blobs.push(b);var t=new Image();t.alt="";t.src=URL.createObjectURL(b);$("thumbs").appendChild(t)},"image/jpeg",.8)};
  im.src=u})};

$("add").onclick=function(){if(!user){openAuth();return}$("form").showModal()};
$("cancel").onclick=function(){$("form").close()};
$("save").onclick=function(){
 var t=$("f_title").value.trim(),pv=$("f_price").value,ph=$("f_phone").value.trim();
 if(!t||pv===""||!(+pv>=0)||ph.replace(/\D/g,"").length<9){toast("عنوان، قیمت و شماره تماس درست را وارد کنید");return}
 var fd=new FormData();fd.append("t",t);fd.append("p",pv);fd.append("c",$("f_cat").value);fd.append("v",$("f_city").value);fd.append("s",$("f_cond").value);fd.append("d",$("f_desc").value.trim());fd.append("ph",ph);
 blobs.forEach(function(b){fd.append("images",b,"p.jpg")});
 $("save").disabled=true;
 api("/api/listings",{method:"POST",body:fd}).then(function(){
  ["f_title","f_price","f_phone","f_desc","f_img"].forEach(function(i){$(i).value=""});blobs=[];$("thumbs").innerHTML="";
  $("form").close();toast("آگهی ثبت شد");load()
 }).catch(function(e){if(e&&e.error==="auth"){user=null;showAcct();$("form").close();openAuth()}else toast(msg(e))}).then(function(){$("save").disabled=false})};

/* ---- accounts ---- */
function showAcct(){$("acct").textContent=user?"خروج":"ورود";$("delAcc").hidden=!user}
$("delAcc").onclick=function(){if(!user||!confirm("حساب و همه آگهی‌های شما برای همیشه حذف می‌شود. ادامه می‌دهید؟"))return;jpost("/api/account/delete",{confirm:true}).then(function(){user=null;showAcct();toast("حساب شما حذف شد");load()}).catch(function(e){toast(msg(e))})};
$("acct").onclick=function(){if(user)api("/api/auth/logout",{method:"POST"}).then(function(){user=null;showAcct();toast("از حساب خارج شدید");load()});else openAuth()};
function openAuth(){step1("phone");$("auth").showModal()}
function step1(m){
 $("authBody").innerHTML='<h2>ورود یا ثبت‌نام</h2><div class="seg"><button class="btn'+(m==="phone"?"":" alt")+'" data-m="phone">شماره موبایل</button><button class="btn'+(m==="email"?"":" alt")+'" data-m="email">ایمیل</button></div>'+(m==="phone"?'<label>شماره موبایل افغانستان<div class="pfx"><span>+93</span><input id="a_id" type="tel" inputmode="numeric" maxlength="10" placeholder="7xxxxxxxx" autocomplete="tel-national"></div></label>':'<label>ایمیل<input id="a_id" type="email" dir="ltr" autocomplete="email" placeholder="name@example.com"></label>')+'<div class="err" id="a_err" role="alert"></div><div class="row"><button class="btn" id="a_send">ارسال کد تأیید</button><button class="btn alt" id="a_x">لغو</button></div>';
 Array.prototype.forEach.call($("authBody").querySelectorAll("[data-m]"),function(b){b.onclick=function(){step1(b.dataset.m)}});
 $("a_x").onclick=function(){$("auth").close()};
 $("a_send").onclick=function(){var id=$("a_id").value.trim();if(!id){$("a_err").textContent="شماره یا ایمیل را وارد کنید";return}
  $("a_send").disabled=true;
  jpost("/api/auth/request",{channel:m,id:id}).then(function(){pend={channel:m,id:id};step2()}).catch(function(e){$("a_err").textContent=msg(e);$("a_send").disabled=false})}}
function step2(){
 $("authBody").innerHTML='<h2>کد تأیید</h2><p class="meta">کد ۶ رقمی برای '+esc(pend.id)+' فرستاده شد و ۵ دقیقه اعتبار دارد. آن را به هیچ‌کس نگویید.</p><input id="a_code" class="otp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" aria-label="کد تأیید"><div class="err" id="a_err" role="alert"></div><div class="row"><button class="btn" id="a_ok">تأیید</button><button class="btn alt" id="a_back">تغییر شماره/ایمیل</button></div>';
 $("a_code").focus();$("a_back").onclick=function(){step1(pend.channel)};
 $("a_ok").onclick=function(){$("a_ok").disabled=true;
  jpost("/api/auth/verify",{channel:pend.channel,id:pend.id,code:$("a_code").value}).then(function(){pend=null;$("auth").close();toast("خوش آمدید");return api("/api/me")}).then(function(r){user=r.user;showAcct();load()})
  .catch(function(e){$("a_err").textContent=msg(e)+(e&&e.error==="bad_code"?" ("+e.left+" تلاش باقی مانده)":"");$("a_ok").disabled=false;if(e&&e.error==="locked")setTimeout(function(){$("auth").close()},2500)})}}

chips();showAcct();api("/api/config").then(function(c){SUPPORT=c.support||""}).catch(function(){});
api("/api/me").then(function(r){user=r.user;showAcct()}).catch(function(){}).then(load);
