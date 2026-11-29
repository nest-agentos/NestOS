export function formatDreamSessionName(project: string, type: string, at: number, timeZone?: string, parameter?: string): string {
    const parts = new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(at);
    const date = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value).join('-');
    return ['梦境', project, type, date, ...(parameter ? [parameter] : [])].join('-');
}

export function isDreamSessionName(title: string): boolean {
    return title.startsWith('dream-') || /^梦境-.+-(?:gitlog|observe|consolidate|weekly|monthly)-\d{4}-\d{2}-\d{2}(?:-.+)?$/.test(title);
}
