Each fixture pair was written by one run of a two-file project (a.test, b.test) in a temp folder, with the folder's path replaced by /tmp/fx. The .xml is the JUnit run; the .log is the plain console run with CI=true.

bun: `bun test a.test.ts b.test.ts --reporter=junit --reporter-outfile=bun.xml` (bun 1.4.5), and `CI=true bun test a.test.ts b.test.ts > bun.log`
node: `node --test --test-reporter=file://skills/run-tests/scripts/node_junit.mjs --test-reporter-destination=node.xml a.test.mjs b.test.mjs` (node 24), and `CI=true node --test a.test.mjs b.test.mjs > node.log`
unittest: `python3 -B skills/run-tests/scripts/unittest_junit.py --out unittest.xml discover -s pkg -t . -p 'test_*.py'`, and `CI=true python3 -B -m unittest discover -s pkg -t . -p 'test_*.py' > unittest.log`
vitest: `vitest run --reporter=junit --outputFile.junit=vitest.xml` (vitest 5.1), and `CI=true vitest run > vitest.log`
jest: `JEST_JUNIT_OUTPUT_FILE=jest.xml JEST_JUNIT_CLASSNAME='{filepath}' JEST_JUNIT_TITLE='{classname} > {title}' JEST_JUNIT_ANCESTOR_SEPARATOR=' > ' jest --reporters=default --reporters=jest-junit`, and `CI=true jest --rootDir=. > jest.log`
pytest: `python3 -m pytest ptest --junitxml=pytest.xml -o junit_family=xunit1 -p no:rerunfailures` (pytest 9.2), and `CI=true python3 -m pytest ptest > pytest.log`
