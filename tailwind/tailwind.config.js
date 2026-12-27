/** Rebuild static/css/app.css after changing classes in the HTML or JS (see README). */
module.exports = {
  darkMode: 'class',
  content: [__dirname + '/../static/*.html', __dirname + '/../static/js/*.js'],
};
