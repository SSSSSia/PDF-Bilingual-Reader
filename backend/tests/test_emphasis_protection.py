"""Markdown 强调不应让首末单词作为变量原样回填。"""
import pytest

from translate.sanitize import protect_formulas


@pytest.mark.parametrize("source", [
    "### _B. Seasonal Weather Patterns_",
    "## __Methods and Results__",
    "_Definition 2 (sampling interval):_",
    "A _long report_ and _another example_.",
    "### _C. A challeng-_ _ing example_",
    "We used _several methods_ to measure _temperature_.",
])
def test_prose_emphasis_is_visible_to_translator(source):
    protected, restore = protect_formulas(source)
    assert protected == source
    assert restore(protected) == source


def test_emphasis_around_formula_and_identifier_still_protects_them():
    source = r"### _Estimating \(p_i\) with batch_size and varying temperatures_"
    protected, restore = protect_formulas(source)
    assert protected == "### _Estimating [[M0]] with [[F0]] and varying temperatures_"
    assert restore("### _用 [[F0]] 和不同温度估计 [[M0]]_") == r"### _用 batch_size 和不同温度估计 \(p_i\)_"


def test_variables_identifiers_unpaired_marks_and_code_are_still_protected():
    source = r"Variables _x_ and _E_⁰ use f_i, q^2 or `_internal_` and seed_value, _unfinished"
    protected, restore = protect_formulas(source)
    assert protected == "Variables [[F0]] and [[F1]] use [[F2]] [[F3]] or [[F4]] and [[F5]] [[F6]]"
    assert restore(protected) == source
