/** Charge estimates at admission and provider-reported usage at settlement. */
export function estimateRoomTokens(text:string):number {
    let ascii=0, unicode=0;
    for (const char of text) {
        if (char.charCodeAt(0)<128) ascii++;
        else unicode+=char.length===2?3:1.5;
    }
    return Math.ceil(ascii/3+unicode);
}

export function estimateRoomInput(request:{messages:readonly unknown[];responseTools?:readonly unknown[]}):number {
    return estimateRoomTokens(JSON.stringify({messages:request.messages,tools:request.responseTools}))+128;
}
