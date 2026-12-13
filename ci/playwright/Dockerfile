# The image the browser jobs run in: Playwright's own for the playwright-core version in package-lock.json and
# docs-site/package-lock.json, with its browsers and their system packages already in it, so no job installs them
# from apt. Dependabot updates this line; test/ci-browsers.test.ts and each workflow's browser-image job fail while
# the image and playwright-core differ.
FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
