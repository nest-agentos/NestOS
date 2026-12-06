"""Render rectangular HTML data tables before the upstream row formatter."""

import re

PIPE_ROW = re.compile(r"^\|[ \t]+\S")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
DIVIDER = re.compile(r":?-+:?")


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


def repair_flattened(rows):
    if len(rows) < 2 or any(row.rstrip().endswith("|") for row in rows):
        return rows
    cells = [[part.strip() for part in re.split(r"(?<!\\)\|", row[1:])] for row in rows]
    width = len(cells[0])
    if width < 2 or any(len(row) != width for row in cells) or all(DIVIDER.fullmatch(cell) for cell in cells[1]):
        return rows
    return [rows[0], pipe_row(["---"] * width), *rows[1:]]


def next_fence(fence, line):
    marker = FENCE.match(line)
    if not marker:
        return fence
    if not fence:
        return marker[1]
    return None if marker[1].startswith(fence) and not marker[2].strip() else fence


def restore_flattened_tables(text):
    """Recover complete row blocks when an HTML table could not be rendered as a whole."""
    output, rows, fence = [], [], None
    for line in text.split("\n"):
        fence = next_fence(fence, line)
        if not fence and PIPE_ROW.match(line):
            rows.append(line)
            continue
        if rows:
            output.extend(repair_flattened(rows))
            rows.clear()
        output.append(line)
    return "\n".join(output + repair_flattened(rows))


def install(fetch):
    upstream_render, upstream_page_text = fetch.render, fetch.page_text

    def render(node, base, out):
        if node.tag == "table" and visible(node, fetch):
            markdown = table_markdown(node, base, fetch)
            if markdown is not None:
                out.append(markdown)
                return
        upstream_render(node, base, out)

    def page_text(body, base, charset):
        title, markdown = upstream_page_text(body, base, charset)
        return title, restore_flattened_tables(markdown)

    fetch.render = render
    fetch.page_text = page_text
