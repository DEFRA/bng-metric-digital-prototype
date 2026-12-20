//
// For guidance on how to add JavaScript see:
// https://prototype-kit.service.gov.uk/docs/adding-css-javascript-and-images
//

window.GOVUKPrototypeKit.documentReady(() => {
  // Baseline column filter (project-dashboard-v4). MOJ Frontend's initAll()
  // doesn't start the filter's toggle button, so start it here. It adds
  // "Show / hide columns" to the action bar (one label for both states; the
  // button's aria-expanded says which) and starts closed unless
  // the filter has data-start-hidden="false" (just after applying).
  const MOJFrontend = window.MOJFrontend
  if (MOJFrontend && MOJFrontend.FilterToggleButton) {
    document
      .querySelectorAll('.app-column-filter [data-module="moj-filter"]')
      .forEach(($filter) => {
        new MOJFrontend.FilterToggleButton($filter, {
          bigModeMediaQuery: '(min-width: 64.0625em)',
          toggleButton: {
            showText: 'Show / hide columns',
            hideText: 'Show / hide columns',
            classes: 'govuk-button--secondary govuk-!-margin-bottom-3'
          },
          toggleButtonContainer: {
            element: $filter
              .closest('.app-column-filter')
              .querySelector('.moj-action-bar__filter')
          }
        })
      })
  }

  // Returning from a habitat's details page (project-dashboard-v4): the
  // address ends with the habitat's row, e.g. #row-ah-004. Without
  // JavaScript the browser scrolls to it. With it, a row in a hidden tab
  // (post intervention) needs its tab selected first; GOV.UK tabs only
  // follow a tab's own #id, and read the selected tab from the page, so set
  // it here. Then scroll to the row again, as the tabs and the column
  // filter button change the page after the browser's first scroll.
  const $row = window.location.hash.startsWith('#row-')
    ? document.getElementById(window.location.hash.slice(1))
    : null
  if ($row) {
    const $panel = $row.closest('.govuk-tabs__panel--hidden')
    if ($panel) {
      const $tabs = $panel.closest('.govuk-tabs')
      $tabs.querySelectorAll('.govuk-tabs__list-item').forEach(($item) => {
        const $tab = $item.querySelector('.govuk-tabs__tab')
        const selected = $tab.hash === `#${$panel.id}`
        $item.classList.toggle('govuk-tabs__list-item--selected', selected)
        $tab.setAttribute('aria-selected', selected ? 'true' : 'false')
        $tab.setAttribute('tabindex', selected ? '0' : '-1')
      })
      $tabs.querySelectorAll('.govuk-tabs__panel').forEach(($p) => {
        $p.classList.toggle('govuk-tabs__panel--hidden', $p !== $panel)
      })
    }
    // Space above the row comes from its scroll-margin-top (application.scss).
    $row.scrollIntoView({ block: 'start' })
  }
})
