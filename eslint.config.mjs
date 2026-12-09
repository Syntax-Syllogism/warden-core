import salesforce from 'eslint-config-salesforce-typescript';

export default [...salesforce, { ignores: ['coverage/**', 'docs/**'] }, { rules: { 'header/header': 'off' } }];
