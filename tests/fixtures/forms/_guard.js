// Shared by the mock forms: records a submission instead of navigating away.
document.addEventListener('submit', (e) => {
  e.preventDefault();
  document.body.dataset.submitted = 'true';
  document.querySelector('form').insertAdjacentHTML('afterend', '<h2 id="confirmation">Thank you for applying!</h2>');
});
