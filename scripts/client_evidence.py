"""Hash-bound per-tool evidence from the PariyaAgent QQ/TIM consumer pipeline."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
import subprocess
from typing import NamedTuple

from acceptance import native_tim_calendar_evidence as native
from acceptance import real_account_a1_evidence as receipts
from acceptance.real_account_a3_evidence import RUNTIME_PATHS


REPORT_GLOB = 'pariya-agent-production-client-e2e-*.json'
EVIDENCE_KIND = 'pariya_agent_tool_client_e2e'
PROFILE = 'public-render'
IMAGE = 'pariya-agent/agy-bangumi-poc:m1'
EVENT_ID = re.compile(r'[0-9a-f]{16}\Z')
PHASES = ['candidate', 'received', 'submitted', 'result', 'rendering', 'sending', 'sent']
MAX_TOOL_CALLS = 9  # One membership check plus up to eight supplied index reads.


def _tool_call_sequence_valid(tool: dict, gateway: object, catalog_by_name: dict[str, dict]) -> bool:
    if not isinstance(gateway, dict) or gateway.get('image') != IMAGE or gateway.get('status') != 'OK':
        return False
    calls = gateway.get('toolCalls')
    if not isinstance(calls, list) or not 1 <= len(calls) <= MAX_TOOL_CALLS:
        return False
    name = tool.get('name')
    states: list[str] = []
    names: list[str] = []
    has_renderer = False
    for call in calls:
        if not isinstance(call, dict) or call.get('server') != 'bangumi':
            return False
        call_name = call.get('name')
        call_tool = catalog_by_name.get(call_name) if isinstance(call_name, str) else None
        if (call_tool is None or call_tool.get('auth') != 'none'
                or call_tool.get('risk') != 'read' or call_name == 'bangumi.call_operation'
                or call.get('state') not in {'DONE', 'ERROR'}):
            return False
        names.append(call_name)
        states.append(call['state'])
        has_renderer = has_renderer or call_name.startswith('bangumi.render_')
    target_states = [state for call_name, state in zip(names, states) if call_name == name]
    if not target_states:
        return False
    error_count = states.count('ERROR')
    if error_count:
        # Preserve the existing same-tool retry case. Companion calls must all
        # succeed, and no mixed-target retry can be attributed safely.
        if names != [name, name] or states != ['ERROR', 'DONE']:
            return False
    elif any(state != 'DONE' for state in states):
        return False
    if type(gateway.get('toolErrors')) is not int or gateway['toolErrors'] != error_count:
        return False
    return gateway.get('artifactReturned') is has_renderer


def _qq_pipeline_valid(value: object) -> bool:
    return (
        isinstance(value, dict)
        and isinstance(value.get('eventId'), str)
        and EVENT_ID.fullmatch(value['eventId']) is not None
        and value.get('phases') == PHASES
        and value.get('resultCode') == 'OK'
        and value.get('sendFailed') is False
        and value.get('uncertain') is False
        and value.get('incomplete') is False
        and value.get('duplicate') is False
        and value.get('orderingViolations') == 0
    )


def report_status(
    report: object, tool: dict, catalog_sha256: str, catalog_by_name: dict[str, dict],
) -> tuple[bool, bool]:
    """Return (QQ pipeline, TIM client) only for a safe, exact current tool report."""
    if (not isinstance(report, dict) or report.get('schemaVersion') != 1
            or report.get('evidenceKind') != EVIDENCE_KIND
            or report.get('catalogSha256') != catalog_sha256
            or report.get('profile') != PROFILE
            or report.get('tool') != tool.get('name')
            or tool.get('risk') != 'read' or tool.get('auth') != 'none'
            or tool.get('name') == 'bangumi.call_operation'
            or not _tool_call_sequence_valid(tool, report.get('gateway'), catalog_by_name)
            or not _qq_pipeline_valid(report.get('qqPipeline'))):
        return False, False

    privacy = report.get('privacy')
    if (not isinstance(privacy, dict)
            or any(privacy.get(key) is not False for key in (
                'messageBodyStored', 'replyBodyStored', 'qqIdStored', 'screenshotStored',
            ))):
        return False, False

    tim_client = report.get('timClient')
    if not isinstance(tim_client, dict):
        return True, False
    calls = report['gateway']['toolCalls']
    has_renderer = any(
        isinstance(call, dict) and isinstance(call.get('name'), str)
        and call['name'].startswith('bangumi.render_')
        for call in calls
    )
    displayed_image = tim_client.get('displayedImage')
    image_origin = tim_client.get('imageOrigin')
    image_display_valid = (
        type(displayed_image) is bool
        and (not has_renderer or displayed_image is True)
        and (not displayed_image or image_origin in {'bangumi_artifact', 'astrbot_presentation'})
        and (not has_renderer or image_origin == 'bangumi_artifact')
    )
    tim_passed = (
        tim_client.get('observed') is True
        and tim_client.get('inputObserved') is True
        and tim_client.get('textDisplayed') is True
        and image_display_valid
        and tim_client.get('evidenceSource') == 'computer_use_observed'
        and tim_client.get('scope') in {'private_dm', 'group_5450494'}
        and tim_client.get('recipientIsBot') is True
        and tim_client.get('onlyAuthorizedConversation') is True
    )
    return True, tim_passed


def tool_client_e2e_sources(
    catalog: list[dict], *, catalog_path: Path, report_dir: Path, root: Path,
) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    """Read sanitized client reports and bind them to the current tool catalog."""
    catalog_sha256 = hashlib.sha256(Path(catalog_path).read_bytes()).hexdigest()
    current = {tool.get('name'): tool for tool in catalog if isinstance(tool, dict)}
    qq_sources: dict[str, set[str]] = {}
    tim_sources: dict[str, set[str]] = {}
    for path in Path(report_dir).glob(REPORT_GLOB):
        try:
            report = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        name = report.get('tool') if isinstance(report, dict) else None
        tool = current.get(name)
        if tool is None:
            continue
        try:
            relative = path.resolve().relative_to(Path(root).resolve()).as_posix()
            if isinstance(report, dict) and report.get('schemaVersion') == 2:
                native_relative = path.absolute().relative_to(Path(root).absolute()).as_posix()
                if native_relative != relative:
                    continue
        except (OSError, ValueError):
            continue
        if isinstance(report, dict) and report.get('schemaVersion') == 2:
            qq_passed, tim_passed = native.native_tim_calendar_status(root, catalog, relative)
        else:
            qq_passed, tim_passed = report_status(report, tool, catalog_sha256, current)
        if not qq_passed:
            continue
        qq_sources.setdefault(name, set()).add(relative)
        if tim_passed:
            tim_sources.setdefault(name, set()).add(relative)
    return qq_sources, tim_sources


LEGACY_ARCHIVE_REVISION = '5c3c2f49251773992bbb7240539f0844cefefe73'
LEGACY_EXECUTED_REVISION = '3122225882cf5875fcf9b9a43bd42034f6f15324'
LEGACY_REPORT_PREFIX = 'docs/live-probes/pariya-agent-production-client-e2e-2026-09-26'


class HistoricalClientObservation(NamedTuple):
    tool: str
    profile: str
    output: str
    report_path: str


def _legacy_client_history(root: Path) -> list[HistoricalClientObservation]:
    try:
        for revision in (LEGACY_ARCHIVE_REVISION, LEGACY_EXECUTED_REVISION):
            receipts._git(root, 'merge-base', '--is-ancestor', revision, 'HEAD')
        catalog_path = ':docs/tool-catalog.json'
        catalog = receipts._git(root, 'show', LEGACY_EXECUTED_REVISION + catalog_path)
        if catalog != receipts._git(root, 'show', LEGACY_ARCHIVE_REVISION + catalog_path):
            return []
        catalog_sha256 = hashlib.sha256(catalog.encode()).hexdigest()
        by_name = {tool['name']: tool for tool in json.loads(catalog)}
        tree = receipts._git(root, 'ls-tree', '-r', LEGACY_ARCHIVE_REVISION, '--', 'docs/live-probes')
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return []

    observed = []
    for entry in tree.splitlines():
        metadata, relative = entry.split('	', 1)
        if (not relative.startswith(LEGACY_REPORT_PREFIX) or not relative.endswith('.json')
                or not metadata.startswith('100644 blob ')):
            continue
        try:
            raw = receipts._read_regular(root, relative)
            if raw != receipts._git(root, 'show', LEGACY_ARCHIVE_REVISION + ':' + relative).encode():
                continue
            report = json.loads(raw)
            tool = report['tool']
            if (report['gateway']['upstreamRevision'] != LEGACY_EXECUTED_REVISION
                    or report_status(report, by_name[tool], catalog_sha256, by_name) != (True, True)):
                continue
            client = report['timClient']
            output = client['imageOrigin'] if client['displayedImage'] else 'text'
            observed.append(HistoricalClientObservation(tool, 'public-render/m1', output, relative))
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            continue
    return observed


def _native_calendar_history(root: Path) -> HistoricalClientObservation | None:
    try:
        raw = receipts._read_regular(root, native.REFERENCE)
        if hashlib.sha256(raw).hexdigest() != native.IMPORT_SHA256:
            return None
        report = json.loads(raw)
        for name, digest in report['evidenceFiles'].items():
            raw = receipts._read_regular(root, name)
            if hashlib.sha256(raw).hexdigest() != digest:
                return None
        for revision in (native.SOURCE_REVISION, report['compatibilityBasisRevision']):
            receipts._git(root, 'merge-base', '--is-ancestor', revision, 'HEAD')
            tree = receipts._git(root, 'ls-tree', '-r', revision, '--', *RUNTIME_PATHS).strip()
            catalog = receipts._git(root, 'show', revision + ':docs/tool-catalog.json')
            if (hashlib.sha256(tree.encode()).hexdigest() != report['runtimeTreeSha256']
                    or hashlib.sha256(catalog.encode()).hexdigest() != report['catalogSha256']):
                return None
        # The observed phases, scope, and opened image are already reviewed and
        # sealed together by the native importer. Only its version binding differs:
        # the archive checks the two original trees, while the importer checks HEAD.
        return HistoricalClientObservation(
            native.TOOL, 'native TIM 2026-11-05', 'opened_bangumi_artifact', native.REFERENCE,
        )
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return None


def historical_client_observations(root: Path) -> list[HistoricalClientObservation]:
    """Return only sealed QQ+TIM pairs from their archived versions."""
    observations = _legacy_client_history(root)
    calendar = _native_calendar_history(root)
    if calendar is not None:
        observations.append(calendar)
    return sorted(observations)
