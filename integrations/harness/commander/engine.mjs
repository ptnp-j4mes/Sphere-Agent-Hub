// MIT-derived text execution engine. Path authorization, approval, source
// hashes and actual file selection belong to T3; this is not a public server.
import { TextFileHandler } from "./text.mjs";
import { analyzeLineEndings,detectLineEnding,normalizeLineEndings } from "./line-ending.mjs";
import { runFuzzySearch,getSimilarityRatio } from "./fuzzy.mjs";
import { writeFileAtomic } from "./atomic-write.mjs";

const MAX=24*1024;
export function validSource(value){
  return typeof value==="string"&&!value.includes("\0")&&Buffer.byteLength(value)<=MAX&&Buffer.from(value,"utf8").toString("utf8")===value;
}
const int=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const lines=value=>value===""?[]:TextFileHandler.splitLinesPreservingEndings(value);
const validNeedle=(value,max)=>validSource(value)&&value.length>0&&value.length<=max&&!/[\r\n]/.test(value);
function safeSlice(text,start,end){
  if(start>0&&/[\udc00-\udfff]/.test(text[start]))start--;
  if(end<text.length&&/[\udc00-\udfff]/.test(text[end]))end++;
  return text.slice(start,end);
}
export function readLines(text,{offset=0,length=100}={}){
  if(!validSource(text)||!int(offset,-24576,24576)||!int(length,1,200))throw Error("Invalid line window");
  const all=lines(text),total=TextFileHandler.countLines(text);
  if(total!==all.length)throw Error("DC line count mismatch");
  const start=offset<0?Math.max(0,total+offset):Math.min(total,offset);
  const end=Math.min(start+length,total);
  return {offset:start,linesRead:end-start,totalLines:total,text:all.slice(start,end).join(""),hasMore:end<total,
    lineEnding:analyzeLineEndings(text).hasMixed?"mixed":detectLineEnding(text)==="\r\n"?"crlf":detectLineEnding(text)==="\r"?"cr":"lf"};
}
// This literal scanner intentionally operates only on already released text
// snapshots. It reuses DC line semantics instead of running a recursive
// ripgrep process over the host filesystem.
export function searchSnapshots(snapshots,{query,maxResults=50}){
  if(!Array.isArray(snapshots)||snapshots.length<1||snapshots.length>8||!validNeedle(query,256)||!int(maxResults,1,80))throw Error("Invalid snapshot search");
  const matches=[];let truncated=false,filesSearched=0;
  for(const {id,file,text,sourceHash} of snapshots){
    if(!validSource(text))throw Error("Invalid snapshot");
    filesSearched++;
    const all=lines(text);
    for(let i=0;i<all.length;i++){
      const line=all[i].replace(/(?:\r\n|\r|\n)$/,""),column=line.indexOf(query);
      if(column===-1)continue;
      if(matches.length===maxResults){truncated=true;break;}
      const start=Math.max(0,column-80),end=Math.min(line.length,column+query.length+80);
      matches.push({id,file,sourceHash,line:i+1,column:column+1,text:safeSlice(line,start,end),clipped:start>0||end<line.length});
    }
    if(truncated)break;
  }
  return {matches,filesSearched,truncated};
}
// Adapt the exact branch of DC performSearchReplace. Preserve uniform CRLF
// and CR files; do not normalize mixed files. Ambiguous overlapping matches
// are refused even when only one non-overlapping replacement would occur.
export function replaceExact(text,oldText,newText){
  if(!validSource(text)||!validSource(oldText)||oldText===""||!validSource(newText))throw Error("Invalid exact edit");
  const mixed=analyzeLineEndings(text).hasMixed,ending=detectLineEnding(text);
  const search=mixed?oldText:normalizeLineEndings(oldText,ending);
  const replacement=mixed?newText:normalizeLineEndings(newText,ending);
  const index=text.indexOf(search);
  if(index<0||text.indexOf(search,index+1)>=0)throw Error("Edit context is missing or ambiguous");
  const result=text.slice(0,index)+replacement+text.slice(index+search.length);
  if(!validSource(result))throw Error("Replacement exceeds source bounds");
  return result;
}
// DC fuzzy matching is advisory. A bounded line window and short query keep
// CPU use limited. A suggestion never authorizes or applies an edit.
export function suggestMatch(text,{query,offset=0,length=20}){
  if(!validSource(query)||query.length<1||query.length>128||!int(length,1,40))throw Error("Invalid fuzzy query");
  const window=readLines(text,{offset,length});
  if(window.text.length===0||window.text.length>2048)throw Error("Use a smaller nonempty line window (2048 UTF-16 code units)");
  const {result}=runFuzzySearch(window.text,query);
  return {offset:window.offset,start:result.start,end:result.end,text:result.value,distance:result.distance,similarity:getSimilarityRatio(result.value,query),advisory:true};
}
// No unrestricted filesystem API is exported through MCP. The trusted local
// controller supplies a checked target plus a final pre-commit hash guard.
export async function commitReviewedText(file,content,{mode,beforeCommit}){
  if(!validSource(content)||!int(mode,0,0o777)||(mode&0o111)||typeof beforeCommit!=="function")throw Error("Invalid reviewed write");
  return writeFileAtomic(file,content,{encoding:"utf8",mode,beforeCommit});
}
