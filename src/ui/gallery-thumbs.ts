import { native } from '../core/runtime';
import type { LibraryFile } from '../core/library';
import { imageBlob, resizeImage } from '../core/video';
import { assetKey } from './gallery-meta';
import { element } from './common';

interface Thumb { blob: Blob; width: number; height: number }

export function galleryThumbs() {
  const cache = new Map<string,Thumb>();
  const visible = new Map<HTMLImageElement,string>();
  const jobs = new Map<HTMLImageElement,()=>Promise<Thumb>>();
  let running = 0;

  async function thumbnail(file:LibraryFile):Promise<Thumb>{
    const key=file.version ?? assetKey(file);
    const cached=file.stamp && cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key,cached);
      return cached;
    }
    let result:Thumb;
    if(file.stamp && file.directory){
      const buffer=await native<ArrayBuffer>('thumbnail',{path:{directory:file.directory,key:file.path,id:file.stamp}});
      const blob=new Blob([buffer],{type:'image/png'});
      const header=new DataView(buffer);
      result={width:header.getUint32(16),height:header.getUint32(20),blob};
    }else{
      const item=await file.load();
      const canvas=await resizeImage(item.blob,520);
      result={width:canvas.width,height:canvas.height,blob:await imageBlob(canvas,'image/png')};
    }
    if(file.stamp){
      cache.set(key,result);
      if(cache.size>96) cache.delete(cache.keys().next().value!);
    }
    return result;
  }
  function release(img:HTMLImageElement):void{
    const url=visible.get(img);
    if(url) URL.revokeObjectURL(url);
    visible.delete(img);
    jobs.delete(img);
    img.removeAttribute('src');
  }
  function drain():void {
    while(running<3 && jobs.size) {
      const [img,read]=jobs.entries().next().value!;
      jobs.delete(img);
      running++;
      void read().then(thumb=>{
        if(visible.get(img)!=='' || !img.isConnected) return;
        const url=URL.createObjectURL(thumb.blob);
        visible.set(img,url);
        img.src=url;
      }).catch((e:Error)=>{
        if(img.isConnected) {img.alt=e.message; img.title=e.message;}
      }).finally(()=>{running--;drain();});
    }
  }
  const readers=new WeakMap<HTMLImageElement,()=>Promise<Thumb>>();
  const observer=new IntersectionObserver(entries=>{
    for(const entry of entries){
      const img=entry.target as HTMLImageElement;
      if(!readers.has(img)) continue;
      if(!entry.isIntersecting) release(img);
      else if(!visible.has(img)){
        visible.set(img,'');
        jobs.set(img,readers.get(img)!);
      }
    }
    drain();
  },{rootMargin:'680px 0px'});
  function attach(img:HTMLImageElement,read:()=>Promise<Thumb>):void{
    img.style.aspectRatio=img.width + ' / ' + img.height;
    img.addEventListener('detach',()=>{observer.unobserve(img);release(img);readers.delete(img);});
    readers.set(img,read);
    observer.observe(img);
  }
  async function external(file:LibraryFile):Promise<HTMLImageElement>{
    const img=element('img','','');
    const {width,height}=await thumbnail(file);
    img.width=width;
    img.height=height;
    img.alt=file.path;
    img.decoding='async';
    attach(img,()=>thumbnail(file));
    return img;
  }
  function reset():void{
    observer.disconnect();
    observer.takeRecords();
    for(const img of visible.keys()) release(img);
    jobs.clear();
  }
  function tile(file:LibraryFile):HTMLImageElement{
    const img=element('img','','');
    img.width=img.height=300;
    img.alt=file.path;
    img.decoding='async';
    attach(img,()=>thumbnail(file));
    return img;
  }
  return { external, tile, attach, reset };
}
