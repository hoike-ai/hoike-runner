import { createRequire as __hoikeRequire } from 'node:module'; const require = __hoikeRequire(import.meta.url);
var TURNS=/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,harmless=text=>text.replace(TURNS,"").replace(/\r\n?|[\u0085\u2028\u2029]/g,`
`).replace(/[^\P{Cc}\n]/gu," ").replace(/^(\s*):(?=:)/gm,"$1:\u200B").replace(/#(?=#[a-z]*\[)/gi,"#\u200B"),escaped=c=>`\\u${c.charCodeAt(0).toString(16).padStart(4,"0")}`,printableJson=json=>json.replace(TURNS,escaped).replace(/[\u007f-\u009f\u2028\u2029]/g,escaped).replace(/#(?=#[a-z]*\[)/gi,escaped);export{harmless,printableJson};
