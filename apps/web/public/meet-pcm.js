// One worklet per MediaStream. Nothing is forwarded to its output.
class MeetPcm extends AudioWorkletProcessor {
 constructor(){super();this.reset();}
 reset(){this.bytes=new Int16Array(sampleRate*3);this.pos=0;this.square=0;}
 process(inputs){
  const channels=inputs[0];
  if(!channels?.length)return true;
  for(let i=0;i<channels[0].length;i++){
   let value=0;
   for(const channel of channels)value+=channel[i]/channels.length;
   this.square+=value*value;
   this.bytes[this.pos++]=Math.round(Math.max(-1,Math.min(1,value))*32767);
   if(this.pos===this.bytes.length){
    if(this.square/this.pos>0.00000025)this.port.postMessage(this.bytes.buffer,[this.bytes.buffer]);
    this.reset();
   }
  }
  return true;
 }
}
registerProcessor('meet-pcm',MeetPcm);
