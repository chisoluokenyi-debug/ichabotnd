(function(){
  "use strict";
  var STORAGE_KEY="icha-language";
  var labels={en:"English",fr:"Français",es:"Español",pt:"Português",ar:"العربية",de:"Deutsch",it:"Italiano",nl:"Nederlands",ru:"Русский",hi:"हिन्दी",zh:"中文",ja:"日本語",ko:"한국어",sw:"Kiswahili",ha:"Hausa",yo:"Yorùbá",ig:"Asụsụ Igbo"};
  function browserCandidates(){
    var list=(navigator.languages&&navigator.languages.length?navigator.languages:[navigator.language||"en"]);
    return list.map(function(raw){
      var value=String(raw||"en").toLowerCase().replace(/_/g,"-");
      if(value.indexOf("zh")===0)return value.indexOf("tw")>=0||value.indexOf("hk")>=0?"zh-TW":"zh-CN";
      return value.split("-")[0];
    });
  }
  function savedLanguage(){try{return localStorage.getItem(STORAGE_KEY)||"";}catch(_){return "";}}
  var preferred=savedLanguage();
  var userSelected=!!preferred;
  var picker;
  var nativeSelect;
  var ready=false;
  var timer;
  function setMessage(message){
    var status=document.getElementById("icha-language-status");
    if(status)status.textContent=message||"";
  }
  function createPicker(){
    var header=document.querySelector("header");
    if(!header||document.getElementById("icha-language-picker"))return;
    var wrap=document.createElement("label");
    wrap.id="icha-language-picker";
    wrap.style.cssText="display:inline-flex;align-items:center;gap:7px;margin:8px 0 8px auto;color:#c5d0e2;font:13px system-ui,sans-serif;white-space:nowrap";
    var label=document.createElement("span");
    label.textContent="Language";
    wrap.appendChild(label);
    picker=document.createElement("select");
    picker.id="icha-language-select";
    picker.setAttribute("aria-label","Choose your language");
    picker.style.cssText="max-width:160px;min-height:40px;padding:7px 10px;border-radius:9px;border:1px solid #ffffff35;background:#111827;color:#fff;font:inherit";
    var english=document.createElement("option");
    english.value="en";english.textContent="English";
    picker.appendChild(english);
    picker.value="en";
    picker.disabled=false;
    wrap.appendChild(picker);header.appendChild(wrap);
    var status=document.createElement("span");
    status.id="icha-language-status";status.setAttribute("role","status");status.setAttribute("aria-live","polite");
    status.style.cssText="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)";
    wrap.appendChild(status);
    var hidden=document.createElement("div");
    hidden.id="google_translate_element";
    hidden.style.cssText="position:absolute!important;left:-9999px!important;top:-9999px!important";
    document.body.appendChild(hidden);
    picker.addEventListener("change",function(){
      if(!picker.value)return;
      userSelected=true;
      applyLanguage(picker.value,true);
    });
  }
  function applyLanguage(code,save){
    if(!nativeSelect)return false;
    var option=Array.prototype.find.call(nativeSelect.options,function(item){return item.value===code;});
    if(!option)return false;
    nativeSelect.value=code==="en"?"":code;
    nativeSelect.dispatchEvent(new Event("change",{bubbles:true}));
    document.documentElement.lang=code==="zh-CN"?"zh-CN":code;
    if(save){try{localStorage.setItem(STORAGE_KEY,code);}catch(_){}}
    setMessage("Language changed to "+(labels[code]||option.textContent)+".");
    return true;
  }
  function populateLanguages(){
    nativeSelect=document.querySelector(".goog-te-combo");
    if(!nativeSelect||!picker)return false;
    var previous=picker.value;
    var options=Array.prototype.filter.call(nativeSelect.options,function(option){return !!option.value;});
    if(!options.length)return false;
    picker.innerHTML="";
    var english=document.createElement("option");
    english.value="en";english.textContent="English";
    picker.appendChild(english);
    options.forEach(function(option){
      var code=option.value;
      if(code==="en"||picker.querySelector('option[value="'+code.replace(/"/g,"\\\"")+'"]'))return;
      var copy=document.createElement("option");
      copy.value=code;copy.textContent=labels[code]||option.textContent||code;
      picker.appendChild(copy);
    });
    picker.disabled=false;
    ready=true;
    var chosen=preferred&&Array.prototype.some.call(picker.options,function(o){return o.value===preferred;})?preferred:"";
    if(!chosen&&!userSelected){
      var candidates=browserCandidates();
      for(var i=0;i<candidates.length;i++){
        if(Array.prototype.some.call(picker.options,function(o){return o.value===candidates[i];})){chosen=candidates[i];break;}
      }
    }
    if(!chosen&&previous&&Array.prototype.some.call(picker.options,function(o){return o.value===previous;}))chosen=previous;
    if(!chosen)chosen="en";
    picker.value=chosen;
    if(chosen!=="en"&&!picker.dataset.initialApplied){
      picker.dataset.initialApplied="1";
      applyLanguage(chosen,false);
    }
    if(chosen==="en")document.documentElement.lang="en";
    setMessage(chosen==="en"?"English is selected.":"");
    return true;
  }
  window.googleTranslateElementInit=function(){
    try{new google.translate.TranslateElement({pageLanguage:"en",autoDisplay:false}, "google_translate_element");}catch(_){}
    var attempts=0;
    timer=setInterval(function(){
      attempts++;
      if(populateLanguages()||attempts>=100){
        clearInterval(timer);
        if(!ready){
          picker.disabled=false;picker.innerHTML='<option value="en">English</option>';
          picker.value="en";document.documentElement.lang="en";
          setMessage("Automatic translation is unavailable right now. The site is shown in English.");
        }
      }
    },250);
  };
  var css=document.createElement("style");
  css.textContent=".goog-te-banner-frame,.goog-te-balloon-frame{display:none!important}body{top:0!important}.skiptranslate{max-width:100%}#icha-language-picker{z-index:90}#icha-language-select{color-scheme:dark}";
  document.head.appendChild(css);
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",createPicker);else createPicker();
  var script=document.createElement("script");
  script.src="https://translate.google.com/translate_a/element.js?cb=googleTranslateElementInit";
  script.async=true;
  script.onerror=function(){
    if(timer)clearInterval(timer);
    if(picker){picker.disabled=false;picker.innerHTML='<option value="en">English</option>';picker.value="en";}
    document.documentElement.lang="en";
    setMessage("Automatic translation is unavailable right now. The site is shown in English.");
  };
  document.head.appendChild(script);
})();