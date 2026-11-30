"""Admit only the exact two Agent/MCP rows after signed live evidence readback."""
import os
from pathlib import Path
import subprocess

from acceptance.native_relation_model_evidence import _json_command

REPORT = 'docs/live-probes/cohort-responses-mixed-coverage-run95-v1.json'
TOOLS = ('bangumi.compare_subject_cohorts', 'bangumi.render_subject_cohort_comparison')


def cohort_responses_live_evidence_sources(root: Path, *, report_dir: Path | None = None,
                                           read_json=_json_command) -> dict[str, set[str]]:
    root = root.resolve()
    if (report_dir is not None and report_dir.resolve() != root / 'docs/live-probes'):
        return {}
    target = root / REPORT
    if 'HARNESS_MOCK_STATE' in os.environ or target.is_symlink() or not target.is_file():
        return {}
    try:
        data = read_json(root, ['node', str(root / 'scripts/acceptance/admit-cohort-responses-live.mjs')])
        if data != {name: [REPORT] for name in TOOLS}:
            return {}
        return {name: {REPORT} for name in TOOLS}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}
