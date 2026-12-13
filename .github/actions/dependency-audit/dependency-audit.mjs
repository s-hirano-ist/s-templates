import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

const [trivy, reportFile] = process.argv.slice(2);
const packageManager = process.env.AUDIT_PACKAGE_MANAGER;
const targets = (process.env.TRIVY_TARGETS ?? "")
	.split(/\r?\n/u)
	.map((target) => target.trim())
	.filter(Boolean);

if (packageManager !== "bun" && packageManager !== "pnpm")
	throw new Error("Expected AUDIT_PACKAGE_MANAGER to be bun or pnpm");
if (targets.length === 0 || targets.some((target) => target.startsWith("-")))
	throw new Error("Expected lockfile paths in TRIVY_TARGETS");

function scan(command, args, validExitCodes, parse) {
	const {
		status,
		stdout,
		stderr,
		error: spawnError,
	} = spawnSync(command, args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (stderr) {
		for (const line of stderr.trimEnd().split(/\r?\n/u)) {
			console.error(`${command} | ${line}`);
		}
	}
	try {
		if (spawnError) throw spawnError;
		if (!validExitCodes.includes(status))
			throw new Error(`Unexpected exit status ${status}`);
		return { findings: parse(JSON.parse(stdout), status) };
	} catch (error) {
		console.error(`${command} ${args.join(" ")}: ${error.message}`);
		return { error: true };
	}
}

function pnpmAudit(check) {
	return scan("pnpm", ["audit", check, "--json"], [0, 1], (result, status) => {
		if (!Array.isArray(result) || (status === 1) !== (result.length > 0))
			throw new Error("Expected a list of pnpm audit findings");
		return result;
	});
}

function bunAudit() {
	return scan(
		"bun",
		["audit", "--json", "--audit-level=high"],
		[0, 1],
		(result, status) => {
			if (result === null || typeof result !== "object" || Array.isArray(result))
				throw new Error("Expected an advisory report from Bun");
			const findings = Object.entries(result).flatMap(([name, advisories]) => {
				if (!Array.isArray(advisories))
					throw new Error("Expected a list of advisories for each package");
				return advisories.map((advisory) => {
					if (typeof advisory?.severity !== "string")
						throw new Error("Expected a severity for each advisory");
					return { ...advisory, name, Severity: advisory.severity.toUpperCase() };
				});
			});
			if ((status === 1) !== findings.some(isBlocking))
				throw new Error("Bun audit status does not match its advisory report");
			return findings;
		},
	);
}

function trivyAudit(target) {
	const args = [
		"fs",
		"--scanners",
		"vuln",
		"--include-dev-deps",
		"--list-all-pkgs",
		"--no-progress",
		"--ignorefile",
		"/dev/null",
		"--config",
		"/dev/null",
		"--format",
		"json",
		"--exit-code",
		"0",
		"--",
		target,
	];
	return scan(trivy, args, [0], (report) => {
		if (!report.Results?.some((result) => result.Packages?.length > 0)) {
			throw new Error(`No packages were found in ${target}`);
		}
		return report.Results.flatMap((result) => result.Vulnerabilities ?? []);
	});
}

function isBlocking({ Severity }) {
	return Severity === "HIGH" || Severity === "CRITICAL";
}

function reportSection(title, result, describe, blocking) {
	if (result.error)
		return `### ${title}\n\nAudit could not complete. See the workflow log.`;

	const { findings } = result;
	if (findings.length === 0) return `### ${title}\n\nNo findings.`;

	const descriptions = findings.map((finding) =>
		describe(finding).replaceAll(/\s+/gu, " "),
	);
	for (const description of descriptions) {
		console.log(`${title} | ${description}`);
	}
	const details = descriptions.slice(0, 15).map((description) => {
		return description
			.slice(0, 350)
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll("@", "&#64;");
	});
	return [
		`### ${title}`,
		"",
		`${findings.length} ${findings.length === 1 ? "finding" : "findings"}${blocking === undefined ? "" : `, ${blocking} blocking`}.`,
		"",
		"<details>",
		"<summary>Findings</summary>",
		"<pre>",
		...details,
		...(findings.length > details.length
			? ["Further findings are in the workflow log."]
			: []),
		"</pre>",
		"</details>",
	].join("\n");
}

const sections = ["## Dependency audit"];
let failed = false;
if (packageManager === "pnpm") {
	const deprecations = pnpmAudit("deprecations");
	const engines = pnpmAudit("engines");
	sections.push(
		`Node.js ${process.version} · ${process.platform}/${process.arch}`,
		reportSection("Deprecated packages", deprecations, (finding) => {
			const { name, version, deprecated, nonDeprecatedVersion, via } = finding;
			return [
				`${name}@${version}`,
				deprecated,
				nonDeprecatedVersion && `Non-deprecated version: ${nonDeprecatedVersion}`,
				via?.length && `Via: ${via.join(" → ")}`,
			]
				.filter(Boolean)
				.join(" | ");
		}),
		reportSection(
			"Runtime compatibility",
			engines,
			({ name, version, wanted, current, projects, via }) =>
				[
					`${name}@${version}`,
					`Requires: ${JSON.stringify(wanted)}`,
					`Current: ${JSON.stringify(current)}`,
					projects?.length && `Projects: ${projects.join(", ")}`,
					via?.length && `Via: ${via.join(" → ")}`,
				]
					.filter(Boolean)
					.join(" | "),
		),
	);
	failed = Boolean(engines.error || engines.findings?.length);
} else {
	const result = bunAudit();
	const blocking = result.findings?.filter(isBlocking).length;
	result.findings?.sort((a, b) => Number(isBlocking(b)) - Number(isBlocking(a)));
	sections.push(
		reportSection(
			"Bun audit",
			result,
			({ Severity, name, title, url }) => `${Severity} · ${name} · ${title} · ${url}`,
			blocking,
		),
	);
	failed = Boolean(result.error || blocking);
}

for (const target of targets) {
	const result = trivyAudit(target);
	const blocking = result.findings?.filter((finding) =>
		isBlocking(finding),
	).length;
	result.findings?.sort(
		(a, b) => Number(isBlocking(b)) - Number(isBlocking(a)),
	);
	sections.push(
		reportSection(
			`Trivy · \`${target}\``,
			result,
			({
				Severity,
				VulnerabilityID,
				PkgName,
				InstalledVersion,
				FixedVersion,
			}) =>
				`${Severity} ${VulnerabilityID} · ${PkgName}@${InstalledVersion}${FixedVersion ? ` → ${FixedVersion}` : ""}`,
			blocking,
		),
	);
	failed ||= Boolean(result.error || blocking);
}

const report = `${sections.join("\n\n")}\n`;
writeFileSync(reportFile, report);
if (process.env.GITHUB_STEP_SUMMARY)
	appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
process.exitCode = failed ? 1 : 0;
