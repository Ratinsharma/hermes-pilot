/** Manual push-to-dictate input. Not an always-on wake word or an offline guarantee.
 * Web Speech implementations may use cloud speech recognition by the browser vendor.
 * Voice can STOP an active session but cannot automatically approve an action.
 */
(()=>{
 const btn=document.getElementById('voice'),status=document.getElementById('voice-status');
 const Engine=globalThis.SpeechRecognition||globalThis.webkitSpeechRecognition;
 if(!Engine){btn.disabled=true;status.textContent='Speech recognition is unavailable in this browser. Use the text box.';return;}
 let mic=null,working=false;
 btn.addEventListener('click',()=>{
  if(working){mic?.stop();return;}
  try{
   mic=new Engine();mic.lang='en-US';mic.interimResults=false;mic.continuous=false;
   mic.onstart=()=>{working=true;btn.textContent='Stop listening';status.textContent='Listening once; voice transcription may be processed by your browser provider.';};
   mic.onend=()=>{working=false;btn.textContent='Dictate';status.textContent='Voice ready. Review and run tasks manually.';};
   mic.onerror=e=>{status.textContent=`Voice unavailable: ${e.error}. Type your request instead.`;};
   mic.onresult=event=>{
    const spoken=Array.from(event.results).map(r=>r[0]?.transcript||'').join(' ').trim();
    if(!spoken)return;
    if(/^(?:hey )?hermes[ ,:]*(?:stop|pause)|^(stop|pause)(?: hermes)?[.!]?$/i.test(spoken)){
     status.textContent='Stop requested.';stop('voice-stop');return;
    }
    const goal=document.getElementById('goal');goal.value=(goal.value?`${goal.value} `:'')+spoken;
    status.textContent='Transcript added. Review it, then select Run task.';
   };
   mic.start();
  }catch(e){status.textContent='Could not start microphone: '+e.message;}
 });
})();
