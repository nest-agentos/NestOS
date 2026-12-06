import unittest

from markdown_tables import restore_flattened_tables


class FlattenedTablesTest(unittest.TestCase):
    def test_restores_consecutive_pipe_rows_and_preserves_code(self):
        rows = "| Model | Rate\n| A | 42\n| B \\| C | 43"
        markdown = f"~~~text\n{rows}\n~~~\n\n{rows}"
        expected = rows.replace("| Model | Rate\n", "| Model | Rate\n| --- | --- |\n")
        fixed = restore_flattened_tables(markdown)
        self.assertEqual(fixed, f"~~~text\n{rows}\n~~~\n\n{expected}")
        self.assertEqual(restore_flattened_tables(fixed), fixed)

    def test_preserves_irregular_rows_and_existing_gfm(self):
        uneven = "| One | Two\n| One | Two | Three"
        formatted = "| Model | Rate |\n| :--- | ---: |\n| A | 42 |"
        for markdown in (uneven, formatted):
            self.assertEqual(restore_flattened_tables(markdown), markdown)
