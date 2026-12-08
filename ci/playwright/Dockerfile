# The image the browser jobs run in: Playwright's own for the playwright-core version in package-lock.json and
# docs-site/package-lock.json, with its browsers and their system packages already in it, so no job installs them
# from apt. Dependabot updates this line; test/ci-browsers.test.ts and each workflow's browser-image job fail while
# the image and playwright-core differ.
FROM mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5
