# The image the browser jobs run in: Playwright's own for the playwright-core version in package-lock.json and
# docs-site/package-lock.json, with its browsers and their system packages already in it, so no job installs them
# from apt. Dependabot updates this line; test/ci-browsers.test.ts and each workflow's browser-image job fail while
# the image and playwright-core differ.
FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199
