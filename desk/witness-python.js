// The harness runs under the isolated interpreter. Import the framework before
// adding the repository to sys.path, so a project file cannot shadow it.
export const pythonHarness=String.raw`
import inspect
import json
import os
import pathlib
import sys
import traceback
import unittest

config = json.loads(sys.argv[1])
sys.argv[:] = [sys.argv[0]]
output = sys.stdout
root = pathlib.Path.cwd()
file = root / config["path"]

def emit(status, detail, **fields):
    output.write("\n" + config["marker"] + json.dumps({"status": status, "detail": detail, **fields}) + "\n")
    output.flush()

def failure(exc_type, trace_file, trace_line):
    return (issubclass(exc_type, AssertionError)
            and pathlib.Path(trace_file).resolve() == file.resolve()
            and trace_line == config.get("assertionLine"))

def run_pytest():
    os.environ["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
    os.environ.pop("PYTEST_ADDOPTS", None)
    try:
        import pytest
    except ImportError:
        return emit("error", "Pytest is unavailable. Use an offline Python runtime with pytest already installed.")
    sys.path.insert(0, str(root))

    class Observer:
        def __init__(self):
            self.collected = []
            self.reports = []
            self.assertion_hit = False
            self.collection_error = False
            self.session_exits = []
            self.started = []

        @pytest.hookimpl(trylast=True)
        def pytest_collection_finish(self, session):
            self.collected = [item.nodeid for item in session.items]
            valid = self.collected == [config["selector"]]
            if valid:
                item = session.items[0]
                location, line, _ = item.location
                valid = pathlib.Path(location).resolve() == file.resolve() and line + 1 == config["line"]
            if not valid:
                raise pytest.UsageError("Witness did not collect exactly the selected declaration.")

        def pytest_collectreport(self, report):
            self.collection_error = self.collection_error or report.failed

        @pytest.hookimpl(hookwrapper=True)
        def pytest_runtest_makereport(self, item, call):
            yield
            info = call.excinfo
            if call.when == "call" and info and info.traceback:
                frame = info.traceback[-1]
                self.assertion_hit = failure(info.type, frame.path, frame.lineno + 1)

        def pytest_runtest_logstart(self, nodeid, location):
            self.started.append(nodeid)

        def pytest_runtest_logreport(self, report):
            self.reports.append(report)

        def pytest_sessionfinish(self, session, exitstatus):
            self.session_exits.append(int(exitstatus))

    observer = Observer()
    exit_code = int(pytest.main(
        ["-o", "addopts=", "--rootdir", str(root), "--color=no", "-p", "no:cacheprovider",
         "-q", "--", "./" + config["selector"]], plugins=[observer]))
    reports = observer.reports
    selector = config["selector"]
    if observer.collection_error:
        return emit("inconclusive", "Pytest reported a collection failure.")
    if observer.session_exits != [exit_code]:
        return emit("error", "Pytest did not produce one consistent session result.")
    if observer.collected != [selector] or observer.started != [selector]:
        return emit("inconclusive", "Pytest did not run exactly the selected declaration.")
    if ([report.when for report in reports] != ["setup", "call", "teardown"]
            or any(report.nodeid != selector or hasattr(report, "wasxfail") for report in reports)
            or not reports[0].passed or not reports[2].passed):
        return emit("inconclusive", "Pytest reported a skipped test, setup or teardown failure, or incomplete execution.")
    if exit_code == 0 and reports[1].passed:
        return emit("passed", "The selected pytest test passed.", executed=1)
    if exit_code == 1 and reports[1].failed:
        return emit("failed", "The selected pytest test failed.", executed=1, assertionHit=observer.assertion_hit)
    return emit("error", "The pytest test result disagreed with the session result.")

def run_unittest():
    sys.path.insert(0, str(root))
    loader = unittest.TestLoader()
    suite = loader.loadTestsFromName(config["selector"])
    def cases(tests):
        for test in tests:
            if isinstance(test, unittest.TestSuite):
                yield from cases(test)
            else:
                yield test
    selected = list(cases(suite))
    if loader.errors:
        output.write("\n".join(loader.errors) + "\n")
    if loader.errors or len(selected) != 1 or selected[0].id() != config["selector"]:
        return emit("inconclusive", "Unittest did not load exactly the selected declaration.")
    method = getattr(selected[0], config["name"])
    if (pathlib.Path(inspect.getsourcefile(method)).resolve() != file.resolve()
            or inspect.getsourcelines(method)[1] != config["line"]):
        return emit("inconclusive", "Unittest loaded a different test declaration.")

    class Observer(unittest.TextTestResult):
        def __init__(self, *args):
            super().__init__(*args)
            self.started = []
            self.successes = []
            self.assertion_hit = False
            self.subtests = False

        def startTest(self, test):
            self.started.append(test.id())
            super().startTest(test)

        def addSuccess(self, test):
            self.successes.append(test.id())
            super().addSuccess(test)

        def addFailure(self, test, err):
            # The last project frame is the assertion caller for TestCase's
            # built-in assertion methods. A helper frame in another file stays
            # the origin and therefore cannot prove the selected assertion.
            frames = traceback.extract_tb(err[2])
            stdlib = pathlib.Path(unittest.__file__).resolve().parent
            frames = [frame for frame in frames if stdlib not in pathlib.Path(frame.filename).resolve().parents]
            if test.id() == config["selector"] and frames and frames[-1].name == config["name"]:
                self.assertion_hit = failure(err[0], frames[-1].filename, frames[-1].lineno)
            super().addFailure(test, err)

        def addSubTest(self, test, subtest, err):
            self.subtests = True
            super().addSubTest(test, subtest, err)

    result = unittest.TextTestRunner(stream=output, resultclass=Observer).run(suite)
    if (result.testsRun != 1 or result.started != [config["selector"]] or result.errors
            or result.skipped or result.expectedFailures or result.unexpectedSuccesses or result.subtests):
        return emit("inconclusive", "Unittest reported a skip, hook error, subtest or incomplete execution.")
    if result.wasSuccessful() and result.successes == [config["selector"]]:
        return emit("passed", "The selected unittest test passed.", executed=1)
    if len(result.failures) == 1 and result.failures[0][0].id() == config["selector"]:
        return emit("failed", "The selected unittest test failed.", executed=1, assertionHit=result.assertion_hit)
    return emit("error", "Unittest did not report a consistent selected-test result.")

try:
    changed = config.get("changedPath")
    if changed:
        try:
            compile((root / changed).read_bytes(), changed, "exec", dont_inherit=True)
        except (SyntaxError, ValueError, OSError) as error:
            output.write(str(error) + "\n")
            emit("inconclusive", "Python could not parse the changed file.")
            sys.exit(0)
    if config["framework"] == "pytest":
        run_pytest()
    else:
        run_unittest()
except Exception as error:
    traceback.print_exc(file=output)
    emit("error", "The Python runner failed to complete: " + str(error)[:250])
`
