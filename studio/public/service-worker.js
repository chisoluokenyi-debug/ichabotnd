self.addEventListener("push",event=>{
 let data={};
 try{data=event.data?event.data.json():{};}catch(_){data={body:event.data?event.data.text():""};}
 const title=String(data.title||"ICHA AI Studio").slice(0,80);
 const options={body:String(data.body||"You have a new update.").slice(0,500),icon:data.icon||"/icon-192.png",badge:data.badge||"/icon-192.png",data:{url:typeof data.url==="string"&&data.url.startsWith("/")&&!data.url.startsWith("//")?data.url:"/"}};
 event.waitUntil(self.registration.showNotification(title,options));
});
self.addEventListener("notificationclick",event=>{
 event.notification.close();
 const target=event.notification.data&&event.notification.data.url||"/";
 event.waitUntil(clients.matchAll({type:"window",includeUncontrolled:true}).then(windows=>{
  for(const client of windows){if("focus" in client){client.navigate(target);return client.focus();}}
  return clients.openWindow(target);
 }));
});
