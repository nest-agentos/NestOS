"""Render rectangular HTML data tables before the upstream row formatter."""

import re


def visible(node, fetch):
    return (node.get("hidden") is None and node.get("aria-hidden") != "true"
            and node.get("role") not in fetch.DROPPED_ROLES)


def table_rows(table, base, fetch):
    rows = [row for row in table.xpath("./tr | ./thead/tr | ./tbody/tr | ./tfoot/tr")
            if visible(row.getparent(), fetch) and visible(row, fetch)]
    result = []
    for row in rows:
        cells = [cell for cell in row.xpath("./th | ./td") if visible(cell, fetch)]
        if any(cell.get(span, "1") != "1" for cell in cells for span in ("colspan", "rowspan")):
            return []
        values = fetch.cells(row, base) if len(cells) == len(row.xpath("./th | ./td")) else None
        if not values:
            return []
        result.append((all(cell.tag == "th" for cell in cells), values))
    return result


def table_markdown(table, base, fetch):
    rows = table_rows(table, base, fetch)
    if not rows or table.get("role") in {"presentation", "none"}:
        return None
    has_header, first = rows[0]
    width = len(first)
    if width < 2 or any(len(values) != width for _, values in rows):
        return None
    header = first if has_header else [""] * width
    data = rows[1:] if has_header else rows
    lines = [pipe_row(header), pipe_row(["---"] * width)]
    lines.extend(pipe_row(values) for _, values in data)
    caption = table.find("caption")
    if caption is not None and visible(caption, fetch):
        lines = [fetch.text_of([caption], base), "", *lines]
    return "\n\n" + "\n".join(lines) + "\n\n"


def pipe_row(cells):
    return "| " + " | ".join(re.sub(r"(?<!\\)\|", r"\\|", cell) for cell in cells) + " |"


def install(fetch):
    upstream_render = fetch.render

    def render(node, base, out):
        if node.tag == "table" and visible(node, fetch):
            markdown = table_markdown(node, base, fetch)
            if markdown is not None:
                out.append(markdown)
                return
        upstream_render(node, base, out)

    fetch.render = render
