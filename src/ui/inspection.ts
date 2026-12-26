import { button,element } from './common';

const scales=new WeakMap<HTMLDialogElement,number>();
export function inspectImage(dialog:HTMLDialogElement,img:HTMLImageElement,bytes:number):HTMLElement{
  const block=element('div','inspection','');
  const view=element('div','inspection-view','');
  const row=element('div','row inspection-tools','');
  const id=dialog.id;
  const fit=button(id+'-fit','适应','btn');
  const pixels=button(id+'-actual','1:1','btn');
  const full=button(id+'-full','全屏','btn');
  const compare=button(id+'-pin','固定对比','btn');
  const dimensions=element('span','mono muted grow','');
  const content=element('div','inspection-images','');
  const fixed=dialog.querySelector<HTMLImageElement>('.inspection-fixed');
  if(fixed) content.append(fixed);
  function labels():void{
    full.textContent=dialog.classList.contains('expanded')?'退出全屏':'全屏';
    compare.textContent=content.querySelector('.inspection-fixed')?'取消对比':'固定对比';
  }
  labels();
  img.draggable=false;
  view.append(img);
  content.append(view);
  row.append(dimensions,fit,pixels,compare,full);
  block.append(content,row);
  function scale(value:number):void{
    if(!img.naturalWidth || !view.clientWidth)return;
    const factor=value || Math.min(view.clientWidth/img.naturalWidth,view.clientHeight/img.naturalHeight);
    scales.set(dialog,value);
    img.style.width= Math.round(img.naturalWidth*factor)+'px';
    img.style.height= Math.round(img.naturalHeight*factor)+'px';
    dimensions.textContent=`${img.naturalWidth} × ${img.naturalHeight}　${Math.round(factor*100)}% · ${(bytes/1024).toFixed(1)} KB`;
  }
  function refresh():void{requestAnimationFrame(()=>scale(scales.get(dialog)??0));}
  fit.onclick=()=>scale(0);
  pixels.onclick=()=>scale(1);
  full.onclick=()=>{dialog.classList.toggle('expanded');labels();refresh();};
  compare.onclick=()=>{
    const prior=content.querySelector('.inspection-fixed');
    if(prior) prior.remove();
    else {
      const pin=element('img','inspection-fixed','');
      pin.src=img.src;
      pin.alt=img.alt;
      content.prepend(pin);
    }
    labels();
    refresh();
  };
  img.ondblclick=()=>scale(scales.get(dialog)===1?0:1);
  view.onwheel=e=>{
    e.preventDefault();
    const rect=view.getBoundingClientRect();
    const x=e.clientX-rect.left,y=e.clientY-rect.top;
    const atX=(view.scrollLeft+x-img.offsetLeft)/img.clientWidth,atY=(view.scrollTop+y-img.offsetTop)/img.clientHeight;
    scale(Math.max(0.02,Math.min(16,img.clientWidth/img.naturalWidth*(e.deltaY>0?0.8:1.25))));
    view.scrollTo(atX*img.clientWidth+img.offsetLeft-x,atY*img.clientHeight+img.offsetTop-y);
  };
  view.onpointerdown=e=>{
    if(e.button!==0)return;
    const x=view.scrollLeft+e.clientX,y=view.scrollTop+e.clientY;
    view.setPointerCapture(e.pointerId);
    view.onpointermove=event=>view.scrollTo(x-event.clientX,y-event.clientY);
    view.onlostpointercapture=()=>{view.onpointermove=null;};
  };
  img.addEventListener('load',refresh,{once:true});
  refresh();
  return block;
}
